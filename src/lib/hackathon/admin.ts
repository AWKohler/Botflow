/**
 * The admin's views of a hackathon (server only): the setup page, the live
 * board, one contestant up close, and judging. Everything here reads the
 * database and Redis only. Nothing wakes a contestant's sandbox, marks the
 * admin as present in their project, or touches their activity clocks: the
 * admin watching must not change what is being watched.
 */
import { NextResponse } from "next/server";
import { and, asc, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import {
  chatMessages,
  chatSessions,
  hackathonEvents,
  hackathonModels,
  hackathonParticipants,
  hackathonProjects,
  hackathonScores,
  hackathons,
  projects,
  type Hackathon,
  type HackathonSettings,
} from "@/db/schema";
import { redis } from "@/lib/redis";
import { requireSameOrigin } from "@/lib/auth/policy";
import { isHackathonAdmin, isPanelAdmin } from "@/lib/panel/auth";
import { auth, identityClient } from "@/lib/auth/server";
import { getUserCredentials } from "@/lib/user-credentials";
import { MODEL_CONFIGS, type ModelId } from "@/lib/agent/models";
import { LLM_PROXY_PROVIDERS } from "@/lib/agent/llm-proxy/providers";
import { MODEL_PRICING } from "@/lib/credits";
import { isTurnLive, type ClaudeCodeTurnRecord } from "@/lib/agent/claude-code/turn-registry";
import { devServerStateKey, type DevServerState } from "@/lib/workspace-control";
import { resolveConvexTeamSlug } from "@/lib/convex-user-provision";
import { listSimHostRows } from "@/lib/sim-hosts/store";
import type { SimHostRuntime, SimHostScope } from "@/lib/sim-hosts/model";
import { effectiveStatus, fundingForSource } from "./shared";
import { getModels, toHackathonRuntime, toModelRuntime, type HackathonRuntime, type ModelRuntime } from "./store";
import { usageBuckets, usageReport, ZERO_USAGE, type UsageTotals } from "./spend";
import { entryProblem, hackathonPrincipal } from "./turn";
import type {
  AdminConnections,
  AdminDetailResponse,
  AdminEvent,
  AdminHackathon,
  AdminHackathonSummary,
  AdminJudgingResponse,
  AdminLiveResponse,
  AdminModel,
  AdminParticipant,
  AdminParticipantDetail,
  AdminProject,
  AdminSubmission,
  AdminTranscriptMessage,
  BotflowModelOption,
} from "./admin-types";

/* ---------------------------------- guard ---------------------------------- */

/**
 * Gate for every /api/hackathon-admin route: site owners and hackathon admins
 * (src/lib/auth/policy.ts), never while signed in as someone else. 404 for
 * anyone else (the admin area isn't advertised); 403 for a cross-site write.
 */
export async function requireHackathonAdmin(
  request: Request,
  opts: { write: boolean },
): Promise<{ adminId: string; owner: boolean } | NextResponse> {
  if (opts.write && !requireSameOrigin(request)) {
    return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  }
  const { userId, actor } = await auth();
  if (!userId || actor || !isHackathonAdmin(userId)) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return { adminId: userId, owner: isPanelAdmin(userId) };
}

/* -------------------------------- serializers ------------------------------ */

export function toAdminHackathon(h: HackathonRuntime, now = Date.now()): AdminHackathon {
  return {
    id: h.id,
    name: h.name,
    tagline: h.tagline,
    brief: h.brief,
    joinCode: h.joinCode,
    status: effectiveStatus(h, now),
    durationMinutes: h.durationMinutes,
    startedAt: h.startedAt,
    endsAt: h.endsAt,
    pausedRemainingMs: h.pausedRemainingMs,
    joinsOpen: h.joinsOpen,
    maxParticipants: h.maxParticipants,
    settings: h.settings,
    awards: h.awards,
    announcement: h.announcement,
    relay: { url: h.relayUrl, hasSecret: Boolean(h.relaySecretEnc) },
    createdAt: h.createdAt,
  };
}

async function toAdminModel(h: HackathonRuntime, m: ModelRuntime, spentMicros: number): Promise<AdminModel> {
  return {
    id: m.id,
    label: m.label,
    glyph: m.glyph,
    description: m.description,
    enabled: m.enabled,
    sortOrder: m.sortOrder,
    harness: m.harness,
    source: m.source,
    baseModelId: m.baseModelId,
    apiModelId: m.apiModelId,
    effort: m.effort,
    endpointBaseUrl: m.endpointBaseUrl,
    hasEndpointKey: Boolean(m.endpointApiKeyEnc),
    viaRelay: m.viaRelay,
    contextTokens: m.contextTokens,
    supportsImages: m.supportsImages,
    priceInput: m.priceInput,
    priceCachedInput: m.priceCachedInput,
    priceOutput: m.priceOutput,
    budgetUsd: m.budgetUsd,
    perUserBudgetUsd: m.perUserBudgetUsd,
    funding: fundingForSource(m.source),
    problem: await entryProblem(h, m).catch(() => "Couldn't check this model."),
    spentMicros,
  };
}

/** credits.ts keeps prices as credits per token; a credit is $0.30 per million tokens. */
const USD_PER_MTOK_PER_CREDIT = 0.3;

export function botflowModelOptions(): BotflowModelOption[] {
  return Object.values(MODEL_CONFIGS)
    .filter((c) => !c.disabled)
    .map((c) => {
      const pricing = MODEL_PRICING[c.id];
      const round = (credits: number | undefined) => Math.round((credits ?? 0) * USD_PER_MTOK_PER_CREDIT * 10_000) / 10_000;
      const env = LLM_PROXY_PROVIDERS[c.provider].platformKeyEnv;
      return {
        id: c.id,
        displayName: c.displayName,
        provider: c.provider,
        apiModelId: c.apiModelId,
        contextTokens: c.maxContextTokens,
        supportsImages: c.supportsImages,
        priceInput: round(pricing?.input),
        priceCachedInput: round(pricing?.cachedInput),
        priceOutput: round(pricing?.output),
        keyConfigured: Boolean(env && process.env[env]),
      };
    });
}

export async function adminConnections(hackathonId: string): Promise<AdminConnections> {
  const creds = await getUserCredentials(hackathonPrincipal(hackathonId));
  return {
    claude: { connected: Boolean(creds.claudeOAuthAccessToken), expiresAt: creds.claudeOAuthExpiresAt },
    chatgpt: {
      connected: Boolean(creds.codexOAuthAccessToken),
      accountId: creds.codexOAuthAccountId,
      expiresAt: creds.codexOAuthExpiresAt,
    },
    convex: { connected: Boolean(creds.convexOAuthAccessToken), team: resolveConvexTeamSlug(creds) },
  };
}

/* --------------------------------- reading --------------------------------- */

/** Straight from the database: the admin always sees their own last write. */
export async function loadHackathon(id: string): Promise<HackathonRuntime | null> {
  const [row] = await getDb().select().from(hackathons).where(eq(hackathons.id, id)).limit(1);
  return row ? toHackathonRuntime(row) : null;
}

export async function listHackathonsForAdmin(): Promise<AdminHackathonSummary[]> {
  const db = getDb();
  const rows: Hackathon[] = await db.select().from(hackathons).orderBy(desc(hackathons.createdAt));
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [participants, projectCounts] = await Promise.all([
    db
      .select({
        hackathonId: hackathonParticipants.hackathonId,
        n: count(),
        submitted: count(hackathonParticipants.submittedProjectId),
      })
      .from(hackathonParticipants)
      .where(and(inArray(hackathonParticipants.hackathonId, ids), eq(hackathonParticipants.status, "active")))
      .groupBy(hackathonParticipants.hackathonId),
    db
      .select({ hackathonId: hackathonProjects.hackathonId, n: count() })
      .from(hackathonProjects)
      .where(inArray(hackathonProjects.hackathonId, ids))
      .groupBy(hackathonProjects.hackathonId),
  ]);
  const byHackathon = new Map(participants.map((p) => [p.hackathonId, p]));
  const projectsBy = new Map(projectCounts.map((p) => [p.hackathonId, Number(p.n)]));
  const now = Date.now();
  return rows.map((row) => ({
    ...toAdminHackathon(toHackathonRuntime(row), now),
    participantCount: Number(byHackathon.get(row.id)?.n ?? 0),
    submissionCount: Number(byHackathon.get(row.id)?.submitted ?? 0),
    projectCount: projectsBy.get(row.id) ?? 0,
  }));
}

async function loadModels(hackathonId: string): Promise<ModelRuntime[]> {
  // Not the cached read: the admin's own edit must show at once.
  const rows = await getDb()
    .select()
    .from(hackathonModels)
    .where(eq(hackathonModels.hackathonId, hackathonId))
    .orderBy(asc(hackathonModels.sortOrder), asc(hackathonModels.createdAt));
  return rows.map(toModelRuntime);
}

export async function adminDetail(id: string, origin: string, viewerIsOwner = false): Promise<AdminDetailResponse | null> {
  const hackathon = await loadHackathon(id);
  if (!hackathon) return null;
  const [models, connections, report, hosts] = await Promise.all([
    loadModels(id),
    adminConnections(id),
    usageReport(id),
    listSimHostRows().catch(() => []),
  ]);
  return {
    serverNow: Date.now(),
    hackathon: toAdminHackathon(hackathon),
    models: await Promise.all(models.map((m) => toAdminModel(hackathon, m, report.byModel[m.id]?.costMicros ?? 0))),
    connections,
    botflowModels: botflowModelOptions(),
    origin,
    viewerIsOwner,
    simHosts: hosts.map((h) => ({
      id: h.id,
      name: h.name,
      runtime: h.runtime as SimHostRuntime,
      scope: h.scope as SimHostScope,
      serving: h.serving,
      macosVersion: h.macosVersion,
      chip: h.chip,
    })),
  };
}

/* ------------------------------- live activity ----------------------------- */

interface ProjectRow {
  id: string;
  userId: string;
  name: string;
  thumbnailUrl: string | null;
  createdAt: Date;
  lastOpened: Date;
  lastSandboxActivityAt: Date | null;
  cloudflareDeploymentUrl: string | null;
  managedDomainHostname: string | null;
  hackathonUserId: string;
}

function parseJson<T>(raw: unknown): T | null {
  if (!raw) return null;
  if (typeof raw === "object") return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return null;
  }
}

/** Someone polled the project's threads within this long: they have it open. */
const PRESENCE_WINDOW_MS = 20_000;

async function projectsOpenNow(projectIds: string[]): Promise<Set<string>> {
  const open = new Set<string>();
  const now = Date.now();
  await Promise.all(
    projectIds.map(async (projectId) => {
      try {
        const all = await redis.hgetall<Record<string, unknown>>(`thread-presence:${projectId}`);
        if (!all) return;
        for (const value of Object.values(all)) {
          const entry = parseJson<{ at?: number }>(value);
          if (entry?.at && now - entry.at < PRESENCE_WINDOW_MS) {
            open.add(projectId);
            return;
          }
        }
      } catch {
        // No presence store: nobody shows as present.
      }
    }),
  );
  return open;
}

/** Every project of a hackathon (or of one contestant in it) with what is happening in it right now. */
async function loadProjects(
  hackathonId: string,
  userId?: string,
): Promise<{ byUser: Map<string, AdminProject[]>; threads: Map<string, { id: string; title: string | null; updatedAt: number; running: boolean }[]> }> {
  const db = getDb();
  const rows: ProjectRow[] = await db
    .select({
      id: projects.id,
      userId: projects.userId,
      name: projects.name,
      thumbnailUrl: projects.thumbnailUrl,
      createdAt: projects.createdAt,
      lastOpened: projects.lastOpened,
      lastSandboxActivityAt: projects.lastSandboxActivityAt,
      cloudflareDeploymentUrl: projects.cloudflareDeploymentUrl,
      managedDomainHostname: projects.managedDomainHostname,
      hackathonUserId: hackathonProjects.userId,
    })
    .from(hackathonProjects)
    .innerJoin(projects, eq(projects.id, hackathonProjects.projectId))
    .where(
      and(
        eq(hackathonProjects.hackathonId, hackathonId),
        isNull(projects.deletedAt),
        ...(userId ? [eq(hackathonProjects.userId, userId)] : []),
      ),
    )
    .orderBy(desc(projects.createdAt));
  const byUser = new Map<string, AdminProject[]>();
  const threads = new Map<string, { id: string; title: string | null; updatedAt: number; running: boolean }[]>();
  if (rows.length === 0) return { byUser, threads };

  const projectIds = rows.map((r) => r.id);
  const threadRows = await db
    .select({
      id: chatSessions.id,
      projectId: chatSessions.projectId,
      title: chatSessions.title,
      updatedAt: chatSessions.updatedAt,
      lastTurnStartedAt: chatSessions.lastTurnStartedAt,
      lastTurnEndedAt: chatSessions.lastTurnEndedAt,
    })
    .from(chatSessions)
    .where(and(inArray(chatSessions.projectId, projectIds), isNull(chatSessions.archivedAt)))
    .orderBy(desc(chatSessions.updatedAt));

  // One round trip each for every thread's turn record and every project's dev server.
  const turnKeys = threadRows.map((t) => `claude-code:turn:${t.projectId}:${t.id}`);
  const [turnRaws, devRaws, open, prompts] = await Promise.all([
    turnKeys.length ? redis.mget<unknown[]>(...turnKeys).catch(() => []) : Promise.resolve([]),
    redis.mget<unknown[]>(...projectIds.map(devServerStateKey)).catch(() => []),
    projectsOpenNow(projectIds),
    lastPrompts(hackathonId),
  ]);
  const liveByProject = new Map<string, { record: ClaudeCodeTurnRecord; title: string | null }>();
  const lastThreadActivity = new Map<string, number>();
  threadRows.forEach((thread, i) => {
    const record = parseJson<ClaudeCodeTurnRecord>(turnRaws?.[i]);
    const running = isTurnLive(record);
    const list = threads.get(thread.projectId) ?? [];
    list.push({ id: thread.id, title: thread.title, updatedAt: thread.updatedAt.getTime(), running });
    threads.set(thread.projectId, list);
    if (running && record && !liveByProject.has(thread.projectId)) {
      liveByProject.set(thread.projectId, { record, title: thread.title });
    }
    const activity = Math.max(thread.lastTurnStartedAt?.getTime() ?? 0, thread.lastTurnEndedAt?.getTime() ?? 0);
    lastThreadActivity.set(thread.projectId, Math.max(lastThreadActivity.get(thread.projectId) ?? 0, activity));
  });

  rows.forEach((row, i) => {
    const dev = parseJson<DevServerState>(devRaws?.[i]);
    const live = liveByProject.get(row.id);
    const lastActive = Math.max(
      row.lastOpened.getTime(),
      row.lastSandboxActivityAt?.getTime() ?? 0,
      lastThreadActivity.get(row.id) ?? 0,
    );
    const prompt = prompts.get(row.id);
    const project: AdminProject = {
      id: row.id,
      name: row.name,
      thumbnailUrl: row.thumbnailUrl,
      createdAt: row.createdAt.getTime(),
      lastActiveAt: lastActive || null,
      devServer: {
        running: Boolean(dev?.running && dev.previewUrl),
        previewUrl: dev?.running ? (dev.previewUrl ?? null) : null,
        updatedAt: dev?.updatedAt ?? null,
      },
      publishedUrl: row.managedDomainHostname ? `https://${row.managedDomainHostname}` : row.cloudflareDeploymentUrl,
      agent: live
        ? { backend: live.record.backend ?? "claude-code", startedAt: live.record.startedAt, threadTitle: live.title }
        : null,
      open: open.has(row.id),
      lastPrompt: prompt?.prompt ?? null,
      lastModel: prompt?.model ?? null,
    };
    const list = byUser.get(row.hackathonUserId) ?? [];
    list.push(project);
    byUser.set(row.hackathonUserId, list);
  });
  return { byUser, threads };
}

/** The most recent prompt in each project, from the feed. */
async function lastPrompts(hackathonId: string): Promise<Map<string, { prompt: string; model: string | null }>> {
  const rows = await getDb()
    .select({ data: hackathonEvents.data })
    .from(hackathonEvents)
    .where(and(eq(hackathonEvents.hackathonId, hackathonId), eq(hackathonEvents.type, "turn_started")))
    .orderBy(desc(hackathonEvents.createdAt))
    .limit(400);
  const out = new Map<string, { prompt: string; model: string | null }>();
  for (const row of rows) {
    const projectId = typeof row.data.projectId === "string" ? row.data.projectId : null;
    if (!projectId || out.has(projectId)) continue;
    out.set(projectId, {
      prompt: typeof row.data.prompt === "string" ? row.data.prompt : "",
      model: typeof row.data.model === "string" ? row.data.model : null,
    });
  }
  return out;
}

interface Person {
  name: string;
  email: string | null;
  imageUrl: string | null;
}

async function people(userIds: string[]): Promise<Map<string, Person>> {
  const out = new Map<string, Person>();
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return out;
  try {
    const client = await identityClient();
    for (let i = 0; i < unique.length; i += 400) {
      const { data } = await client.users.getUserList({ userId: unique.slice(i, i + 400), limit: 500 });
      for (const u of data) {
        out.set(u.id, {
          name: u.fullName || u.username || u.primaryEmailAddress.emailAddress,
          email: u.primaryEmailAddress.emailAddress,
          imageUrl: u.imageUrl || null,
        });
      }
    }
  } catch (err) {
    console.error("[hackathon] couldn't load contestant names:", err);
  }
  return out;
}

const ONLINE_WINDOW_MS = 90_000;

async function loadParticipants(hackathonId: string, onlyUserId?: string): Promise<{
  participants: AdminParticipant[];
  threads: Map<string, { id: string; title: string | null; updatedAt: number; running: boolean }[]>;
  byModel: Awaited<ReturnType<typeof usageReport>>["byModel"];
  total: UsageTotals;
}> {
  const db = getDb();
  const rows = await db
    .select()
    .from(hackathonParticipants)
    .where(
      and(
        eq(hackathonParticipants.hackathonId, hackathonId),
        ...(onlyUserId ? [eq(hackathonParticipants.userId, onlyUserId)] : []),
      ),
    )
    .orderBy(asc(hackathonParticipants.joinedAt));
  const [{ byUser, threads }, report, who] = await Promise.all([
    loadProjects(hackathonId, onlyUserId),
    usageReport(hackathonId, onlyUserId),
    people(rows.map((r) => r.userId)),
  ]);
  const now = Date.now();
  const participants: AdminParticipant[] = rows.map((row) => {
    const mine = byUser.get(row.userId) ?? [];
    const person = who.get(row.userId);
    const lastActive = Math.max(0, ...mine.map((p) => p.lastActiveAt ?? 0));
    const busy = mine.some((p) => p.agent || p.open);
    const budget = row.budgetUsd == null || row.budgetUsd === "" ? null : Number(row.budgetUsd);
    return {
      id: row.id,
      userId: row.userId,
      name: row.displayName || person?.name || "Contestant",
      email: person?.email ?? null,
      imageUrl: person?.imageUrl ?? null,
      status: row.status === "removed" ? "removed" : "active",
      joinedAt: row.joinedAt.getTime(),
      budgetUsd: Number.isFinite(budget) ? budget : null,
      usage: report.byUser[row.userId] ?? ZERO_USAGE,
      lastActiveAt: lastActive || null,
      online: busy || (lastActive > 0 && now - lastActive < ONLINE_WINDOW_MS),
      projects: mine,
      submission: row.submittedProjectId
        ? { projectId: row.submittedProjectId, submittedAt: row.submittedAt?.getTime() ?? null, note: row.submissionNote }
        : null,
    };
  });
  return { participants, threads, byModel: report.byModel, total: report.total };
}

export async function adminLive(id: string): Promise<AdminLiveResponse | null> {
  const hackathon = await loadHackathon(id);
  if (!hackathon) return null;
  const db = getDb();
  const [{ participants, byModel, total }, eventRows, buckets, lineup] = await Promise.all([
    loadParticipants(id),
    db
      .select()
      .from(hackathonEvents)
      .where(eq(hackathonEvents.hackathonId, id))
      .orderBy(desc(hackathonEvents.createdAt))
      .limit(80),
    usageBuckets(id),
    getModels(id),
  ]);
  const names = new Map(participants.map((p) => [p.userId, p.name]));
  const events: AdminEvent[] = eventRows.map((e) => ({
    id: e.id,
    type: e.type,
    at: e.createdAt.getTime(),
    userId: e.userId,
    who: e.userId ? (names.get(e.userId) ?? null) : null,
    data: e.data,
  }));
  const active = participants.filter((p) => p.status === "active");
  const allProjects = active.flatMap((p) => p.projects);
  const labels = new Map(lineup.map((m) => [m.id, m]));
  return {
    serverNow: Date.now(),
    hackathon: toAdminHackathon(hackathon),
    totals: {
      ...total,
      participants: active.length,
      online: active.filter((p) => p.online).length,
      projects: allProjects.length,
      submissions: active.filter((p) => p.submission).length,
      agentsRunning: allProjects.filter((p) => p.agent).length,
      devServers: allProjects.filter((p) => p.devServer.running).length,
    },
    participants,
    events,
    buckets,
    models: Object.entries(byModel).map(([modelId, usage]) => ({
      id: modelId,
      label: labels.get(modelId)?.label ?? usage.label,
      funding: usage.funding,
      usage,
    })),
  };
}

/* ------------------------------ one contestant ----------------------------- */

const TRANSCRIPT_LIMIT = 60;
const TRANSCRIPT_TEXT_MAX = 4_000;

/** Flatten a stored message into text and the names of the tools it used. */
function flattenMessage(content: unknown): { text: string; tools: string[] } {
  const stored = content as { parts?: unknown } | unknown[] | null;
  const parts = Array.isArray(stored) ? stored : Array.isArray((stored as { parts?: unknown })?.parts) ? ((stored as { parts: unknown[] }).parts) : [];
  const texts: string[] = [];
  const tools: string[] = [];
  for (const raw of parts) {
    const part = raw as { type?: unknown; text?: unknown; toolName?: unknown } | null;
    if (!part || typeof part.type !== "string") continue;
    if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
    else if (part.type === "dynamic-tool" && typeof part.toolName === "string") tools.push(part.toolName);
    else if (part.type.startsWith("tool-")) tools.push(part.type.slice(5));
  }
  return { text: texts.join("\n").trim().slice(0, TRANSCRIPT_TEXT_MAX), tools };
}

export async function adminParticipantDetail(
  hackathonId: string,
  participantId: string,
  projectId: string | null,
): Promise<AdminParticipantDetail | null> {
  const db = getDb();
  const [row] = await db
    .select({ userId: hackathonParticipants.userId })
    .from(hackathonParticipants)
    .where(and(eq(hackathonParticipants.id, participantId), eq(hackathonParticipants.hackathonId, hackathonId)))
    .limit(1);
  if (!row) return null;
  const [{ participants, threads, byModel }, lineup] = await Promise.all([
    loadParticipants(hackathonId, row.userId),
    getModels(hackathonId),
  ]);
  const participant = participants[0];
  if (!participant) return null;
  // Only a project of this contestant in this hackathon can be looked at.
  const project =
    participant.projects.find((p) => p.id === projectId) ??
    participant.projects.find((p) => p.agent) ??
    participant.projects.find((p) => p.devServer.running) ??
    participant.projects[0] ??
    null;
  const projectThreads = project ? (threads.get(project.id) ?? []) : [];
  const thread = projectThreads.find((t) => t.running) ?? projectThreads[0] ?? null;
  let transcript: AdminTranscriptMessage[] = [];
  if (thread) {
    const messages = await db
      .select({
        messageId: chatMessages.messageId,
        role: chatMessages.role,
        content: chatMessages.content,
        createdAt: chatMessages.createdAt,
      })
      .from(chatMessages)
      .where(eq(chatMessages.sessionId, thread.id))
      .orderBy(desc(chatMessages.createdAt))
      .limit(TRANSCRIPT_LIMIT);
    transcript = messages
      .reverse()
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        id: m.messageId,
        role: m.role as "user" | "assistant",
        ...flattenMessage(m.content),
        at: m.createdAt.getTime(),
      }))
      .filter((m) => m.text || m.tools.length > 0);
  }
  const labels = new Map(lineup.map((m) => [m.id, m.label]));
  return {
    participant,
    usageByModel: Object.entries(byModel).map(([modelId, usage]) => ({
      id: modelId,
      label: labels.get(modelId) ?? usage.label,
      funding: usage.funding,
      usage,
    })),
    project,
    threads: projectThreads,
    transcript,
  };
}

/** True when the project belongs to this hackathon (the only projects the admin's routes act on). */
export async function projectInHackathon(hackathonId: string, projectId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ projectId: hackathonProjects.projectId })
    .from(hackathonProjects)
    .where(and(eq(hackathonProjects.projectId, projectId), eq(hackathonProjects.hackathonId, hackathonId)))
    .limit(1);
  return Boolean(row);
}

/* ---------------------------------- judging -------------------------------- */

export const DEFAULT_CRITERIA: NonNullable<HackathonSettings["criteria"]> = [
  { id: "idea", label: "Idea", max: 10, weight: 1 },
  { id: "execution", label: "Execution", max: 10, weight: 1 },
  { id: "polish", label: "Polish", max: 10, weight: 1 },
];

export async function adminJudging(id: string): Promise<AdminJudgingResponse | null> {
  const hackathon = await loadHackathon(id);
  if (!hackathon) return null;
  const criteria = hackathon.settings.criteria?.length ? hackathon.settings.criteria : DEFAULT_CRITERIA;
  const [{ participants }, scoreRows] = await Promise.all([
    loadParticipants(id),
    getDb().select().from(hackathonScores).where(eq(hackathonScores.hackathonId, id)),
  ]);
  const judges = [...new Set(scoreRows.map((s) => s.judge))].sort();
  const scoresBy = new Map<string, Record<string, Record<string, number>>>();
  for (const s of scoreRows) {
    const value = Number(s.score);
    if (!Number.isFinite(value)) continue;
    const forParticipant = scoresBy.get(s.participantId) ?? {};
    (forParticipant[s.criterionId] ??= {})[s.judge] = value;
    scoresBy.set(s.participantId, forParticipant);
  }
  const maxTotal = criteria.reduce((sum, c) => sum + c.max * c.weight, 0);
  const submissions: AdminSubmission[] = [];
  const missing: AdminJudgingResponse["missing"] = [];
  for (const p of participants) {
    if (p.status !== "active") continue;
    const project = p.submission ? p.projects.find((x) => x.id === p.submission!.projectId) : undefined;
    if (!p.submission || !project) {
      missing.push({ participantId: p.id, name: p.name, projectCount: p.projects.length });
      continue;
    }
    const scores = scoresBy.get(p.id) ?? {};
    // Each criterion: the judges' average, weighted.
    const total = criteria.reduce((sum, c) => {
      const given = Object.values(scores[c.id] ?? {});
      if (given.length === 0) return sum;
      return sum + (given.reduce((a, b) => a + b, 0) / given.length) * c.weight;
    }, 0);
    submissions.push({
      participantId: p.id,
      userId: p.userId,
      name: p.name,
      imageUrl: p.imageUrl,
      note: p.submission.note,
      submittedAt: p.submission.submittedAt,
      project,
      scores,
      total: Math.round(total * 100) / 100,
      maxTotal,
      usage: p.usage,
    });
  }
  submissions.sort((a, b) => b.total - a.total || (a.submittedAt ?? 0) - (b.submittedAt ?? 0));
  return { serverNow: Date.now(), hackathon: toAdminHackathon(hackathon), criteria, judges, submissions, missing };
}

/** Botflow model ids, for validating a lineup entry's base model. */
export function isBotflowModelId(value: unknown): value is ModelId {
  return typeof value === "string" && value in MODEL_CONFIGS;
}
