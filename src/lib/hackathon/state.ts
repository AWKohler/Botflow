/**
 * What a contestant's browser is told about hackathons (GET /api/hackathon):
 * whether to show the tab, the clock, the lineup as it is right now, their
 * hackathon projects and their submission. Polled every few seconds while the
 * editor or the Hackathon page is open, which is what makes the admin's
 * changes show up live.
 */
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { hackathonParticipants, hackathonProjects, projects } from "@/db/schema";
import { redis } from "@/lib/redis";
import {
  hackathonBackendOf,
  hackathonPlatformsOf,
  EMPTY_HACKATHON_STATE,
  effectiveStatus,
  type HackathonProjectPublic,
  type HackathonPublic,
  type HackathonResultPublic,
  type HackathonStateResponse,
} from "./shared";
import {
  anyHackathonRunning,
  countParticipants,
  currentEnrollment,
  hackathonIdForProject,
  logHackathonEvent,
  touchHackathon,
  type HackathonRuntime,
} from "./store";
import { publicLineup } from "./turn";
import { hackathonConvexConnection } from "./convex";

async function participantCount(hackathonId: string): Promise<number> {
  const key = `hk:count:${hackathonId}`;
  try {
    const hit = await redis.get<number | string>(key);
    if (hit != null) return Number(hit);
  } catch {
    // read through
  }
  const n = await countParticipants(hackathonId);
  redis.setex(key, 15, n).catch(() => {});
  return n;
}

export async function toHackathonPublic(hackathon: HackathonRuntime, now: number): Promise<HackathonPublic> {
  const status = effectiveStatus(hackathon, now);
  return {
    id: hackathon.id,
    name: hackathon.name,
    tagline: hackathon.tagline,
    brief: hackathon.brief,
    status,
    durationMinutes: hackathon.durationMinutes,
    startedAt: hackathon.startedAt,
    endsAt: hackathon.endsAt,
    pausedRemainingMs: hackathon.pausedRemainingMs,
    allowPersonalModels: Boolean(hackathon.settings.allowPersonalModels),
    submissionsLocked: Boolean(hackathon.settings.submissionsLocked) || status === "judging" || status === "complete",
    providesConvex: Boolean(await hackathonConvexConnection(hackathon).catch(() => null)),
    platforms: hackathonPlatformsOf(hackathon.settings),
    backend: hackathonBackendOf(hackathon.settings),
    databaseSource: hackathon.settings.convexMode === "hackathon" ? "hackathon" : "own",
    announcement: hackathon.announcement,
    participantCount: await participantCount(hackathon.id).catch(() => 0),
  };
}

/** A contestant's projects in a hackathon, newest first. */
export async function hackathonProjectsOf(hackathonId: string, userId: string): Promise<HackathonProjectPublic[]> {
  const rows = await getDb()
    .select({
      id: projects.id,
      name: projects.name,
      thumbnailUrl: projects.thumbnailUrl,
      createdAt: projects.createdAt,
      updatedAt: projects.updatedAt,
    })
    .from(hackathonProjects)
    .innerJoin(projects, eq(projects.id, hackathonProjects.projectId))
    .where(
      and(
        eq(hackathonProjects.hackathonId, hackathonId),
        eq(hackathonProjects.userId, userId),
        isNull(projects.deletedAt),
      ),
    )
    .orderBy(desc(projects.createdAt));
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    thumbnailUrl: r.thumbnailUrl,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }));
}

/** Awards the admin has revealed, with the winners' names. */
async function revealedResults(hackathon: HackathonRuntime, myParticipantId: string): Promise<HackathonResultPublic[]> {
  const awards = hackathon.awards ?? [];
  const winnerIds = awards.filter((a) => a.revealedAt && a.participantId).map((a) => a.participantId as string);
  const winners = winnerIds.length
    ? await getDb()
        .select({
          id: hackathonParticipants.id,
          displayName: hackathonParticipants.displayName,
          projectName: projects.name,
        })
        .from(hackathonParticipants)
        .leftJoin(projects, eq(projects.id, hackathonParticipants.submittedProjectId))
        .where(inArray(hackathonParticipants.id, winnerIds))
    : [];
  const byId = new Map(winners.map((w) => [w.id, w]));
  return awards.map((award) => {
    const winner = award.revealedAt && award.participantId ? byId.get(award.participantId) : undefined;
    return {
      awardId: award.id,
      title: award.title,
      winner: winner
        ? {
            participantId: winner.id,
            displayName: winner.displayName ?? "A contestant",
            projectName: winner.projectName ?? null,
            isMe: winner.id === myParticipantId,
          }
        : null,
    };
  });
}

export async function hackathonStateFor(userId: string, projectId?: string | null): Promise<HackathonStateResponse> {
  const now = Date.now();
  const [running, enrollment] = await Promise.all([anyHackathonRunning(now), currentEnrollment(userId, now)]);
  if (!enrollment) return { ...EMPTY_HACKATHON_STATE, active: running, serverNow: now };

  const { hackathon, participant } = enrollment;
  const status = effectiveStatus(hackathon, now);
  const db = getDb();
  const [[me], models, mine, pub, projectHackathonId] = await Promise.all([
    db.select().from(hackathonParticipants).where(eq(hackathonParticipants.id, participant.id)).limit(1),
    status === "open" || status === "live" || status === "paused" ? publicLineup(hackathon, participant) : Promise.resolve([]),
    hackathonProjectsOf(hackathon.id, userId),
    toHackathonPublic(hackathon, now),
    projectId ? hackathonIdForProject(projectId).catch(() => null) : Promise.resolve(null),
  ]);
  const results = status === "complete" ? await revealedResults(hackathon, participant.id) : [];

  return {
    active: true,
    serverNow: now,
    hackathon: pub,
    me: me
      ? {
          participantId: me.id,
          displayName: me.displayName,
          status: me.status === "removed" ? "removed" : "active",
          submittedProjectId: me.submittedProjectId,
          submittedAt: me.submittedAt?.toISOString() ?? null,
          submissionNote: me.submissionNote,
        }
      : null,
    models,
    defaultModelId: hackathon.settings.defaultModelId ?? null,
    projects: mine,
    results,
    projectInHackathon: Boolean(projectHackathonId && projectHackathonId === hackathon.id),
  };
}

export type SubmitResult = { ok: true } | { ok: false; status: number; message: string };

/**
 * Enter (or change, or withdraw with `projectId: null`) a contestant's
 * submission. It must be one of the projects they created in the hackathon,
 * and submissions must still be open.
 */
export async function submitToHackathon(input: {
  userId: string;
  hackathonId: string;
  projectId: string | null;
  note: string | null;
}): Promise<SubmitResult> {
  const enrollment = await currentEnrollment(input.userId);
  if (!enrollment || enrollment.hackathon.id !== input.hackathonId || enrollment.participant.status !== "active") {
    return { ok: false, status: 404, message: "You're not in this hackathon." };
  }
  const { hackathon, participant } = enrollment;
  const status = effectiveStatus(hackathon);
  if (status === "open") return { ok: false, status: 409, message: "The hackathon hasn't started yet." };
  if (status === "judging" || status === "complete" || hackathon.settings.submissionsLocked) {
    return { ok: false, status: 409, message: "Submissions are closed." };
  }
  const db = getDb();
  let projectName: string | null = null;
  if (input.projectId) {
    const mine = await hackathonProjectsOf(hackathon.id, input.userId);
    const project = mine.find((p) => p.id === input.projectId);
    if (!project) {
      return { ok: false, status: 400, message: "Pick one of the projects you created during this hackathon." };
    }
    projectName = project.name;
  }
  await db
    .update(hackathonParticipants)
    .set({
      submittedProjectId: input.projectId,
      submittedAt: input.projectId ? new Date() : null,
      submissionNote: input.projectId ? (input.note?.trim().slice(0, 280) || null) : null,
    })
    .where(eq(hackathonParticipants.id, participant.id));
  await touchHackathon(hackathon.id, { userIds: [input.userId] });
  if (input.projectId) {
    await logHackathonEvent(hackathon.id, "submitted", input.userId, { projectId: input.projectId, name: projectName });
  }
  return { ok: true };
}
