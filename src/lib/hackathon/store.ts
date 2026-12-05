/**
 * Hackathon data access (server only). Everything that reads a hackathon on a
 * hot path — the LLM proxy on every model request, the contestants' state
 * poll — goes through the short Redis caches here; every write goes through
 * `touchHackathon`, which drops them, so an admin's change is live within a
 * request or two, not a deploy.
 */
import { randomInt } from "node:crypto";
import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { getDb } from "@/db";
import {
  hackathonEvents,
  hackathonModels,
  hackathonParticipants,
  hackathonProjects,
  hackathons,
  type Hackathon,
  type HackathonAnnouncement,
  type HackathonAward,
  type HackathonModel,
  type HackathonParticipant,
  type HackathonSettings,
} from "@/db/schema";
import { redis } from "@/lib/redis";
import { MODEL_CONFIGS, type EffortLevel, type ModelId } from "@/lib/agent/models";
import type { AgentBackend } from "@/lib/agent/backend-resolution";
import {
  JOIN_CODE_ALPHABET,
  JOIN_CODE_LENGTH,
  RUNNING_STATUSES,
  VISIBLE_STATUSES,
  effectiveStatus,
  type HackathonSource,
  type HackathonStatus,
} from "./shared";

/* ------------------------------ cached shapes ------------------------------ */

/** A hackathon as the hot paths use it (dates as epoch ms: it round-trips JSON). */
export interface HackathonRuntime {
  id: string;
  name: string;
  tagline: string | null;
  brief: string | null;
  joinCode: string;
  status: string;
  durationMinutes: number;
  startedAt: number | null;
  endsAt: number | null;
  pausedRemainingMs: number | null;
  joinsOpen: boolean;
  maxParticipants: number | null;
  settings: HackathonSettings;
  awards: HackathonAward[];
  announcement: HackathonAnnouncement | null;
  relayUrl: string | null;
  relaySecretEnc: string | null;
  createdAt: number;
}

/** A lineup entry as the hot paths use it. The endpoint key stays encrypted. */
export interface ModelRuntime {
  id: string;
  hackathonId: string;
  label: string;
  glyph: string | null;
  description: string | null;
  enabled: boolean;
  sortOrder: number;
  harness: AgentBackend;
  source: HackathonSource;
  baseModelId: ModelId | null;
  apiModelId: string;
  effort: EffortLevel | null;
  endpointBaseUrl: string | null;
  endpointApiKeyEnc: string | null;
  viaRelay: boolean;
  contextTokens: number;
  supportsImages: boolean;
  priceInput: number | null;
  priceCachedInput: number | null;
  priceOutput: number | null;
  budgetUsd: number | null;
  perUserBudgetUsd: number | null;
}

export interface ParticipantRuntime {
  id: string;
  userId: string;
  status: "active" | "removed";
  displayName: string | null;
  budgetUsd: number | null;
}

function num(value: string | null | undefined): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toHackathonRuntime(row: Hackathon): HackathonRuntime {
  return {
    id: row.id,
    name: row.name,
    tagline: row.tagline,
    brief: row.brief,
    joinCode: row.joinCode,
    status: row.status,
    durationMinutes: row.durationMinutes,
    startedAt: row.startedAt?.getTime() ?? null,
    endsAt: row.endsAt?.getTime() ?? null,
    pausedRemainingMs: row.pausedRemainingMs,
    joinsOpen: row.joinsOpen,
    maxParticipants: row.maxParticipants,
    settings: row.settings ?? {},
    awards: row.awards ?? [],
    announcement: row.announcement ?? null,
    relayUrl: row.relayUrl,
    relaySecretEnc: row.relaySecretEnc,
    createdAt: row.createdAt.getTime(),
  };
}

const DEFAULT_CONTEXT_TOKENS = 128_000;

export function toModelRuntime(row: HackathonModel): ModelRuntime {
  const base = row.baseModelId && row.baseModelId in MODEL_CONFIGS ? (row.baseModelId as ModelId) : null;
  return {
    id: row.id,
    hackathonId: row.hackathonId,
    label: row.label,
    glyph: row.glyph,
    description: row.description,
    enabled: row.enabled,
    sortOrder: row.sortOrder,
    harness: row.harness as AgentBackend,
    source: row.source as HackathonSource,
    baseModelId: base,
    apiModelId: row.apiModelId,
    effort: (row.effort as EffortLevel | null) ?? null,
    endpointBaseUrl: row.endpointBaseUrl,
    endpointApiKeyEnc: row.endpointApiKeyEnc,
    viaRelay: row.viaRelay,
    contextTokens: row.contextTokens ?? (base ? MODEL_CONFIGS[base].maxContextTokens : DEFAULT_CONTEXT_TOKENS),
    supportsImages: row.supportsImages,
    priceInput: num(row.priceInput),
    priceCachedInput: num(row.priceCachedInput),
    priceOutput: num(row.priceOutput),
    budgetUsd: num(row.budgetUsd),
    perUserBudgetUsd: num(row.perUserBudgetUsd),
  };
}

/* ---------------------------------- caches --------------------------------- */

const TTL = 60;
const kHackathon = (id: string) => `hk:h:${id}`;
const kModels = (id: string) => `hk:models:${id}`;
const kVisible = "hk:visible";
const kProject = (projectId: string) => `hk:proj:${projectId}`;
const kParticipant = (id: string, userId: string) => `hk:part:${id}:${userId}`;
const kEnrollment = (userId: string) => `hk:enroll:${userId}`;

async function cached<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  try {
    const raw = await redis.get<{ v: T } | string>(key);
    const hit = typeof raw === "string" ? (JSON.parse(raw) as { v: T }) : raw;
    if (hit && typeof hit === "object" && "v" in hit) return hit.v;
  } catch {
    // Redis down: read through.
  }
  const value = await load();
  redis.setex(key, ttl, JSON.stringify({ v: value })).catch(() => {});
  return value;
}

/** Drop what is cached about a hackathon. Call after every write to it. */
export async function touchHackathon(id: string, opts: { userIds?: string[] } = {}): Promise<void> {
  const keys = [kHackathon(id), kModels(id), kVisible];
  for (const userId of opts.userIds ?? []) keys.push(kParticipant(id, userId), kEnrollment(userId));
  await Promise.all(keys.map((k) => redis.del(k).catch(() => 0)));
}

/* --------------------------------- reading --------------------------------- */

export async function getHackathonRow(id: string): Promise<Hackathon | null> {
  const [row] = await getDb().select().from(hackathons).where(eq(hackathons.id, id)).limit(1);
  return row ?? null;
}

export async function getHackathon(id: string): Promise<HackathonRuntime | null> {
  return cached(kHackathon(id), TTL, async () => {
    const row = await getHackathonRow(id);
    return row ? toHackathonRuntime(row) : null;
  });
}

/** Every entry in a hackathon's lineup, in order (switched off ones included). */
export async function getModels(hackathonId: string): Promise<ModelRuntime[]> {
  return cached(kModels(hackathonId), TTL, async () => {
    const rows = await getDb()
      .select()
      .from(hackathonModels)
      .where(eq(hackathonModels.hackathonId, hackathonId))
      .orderBy(asc(hackathonModels.sortOrder), asc(hackathonModels.createdAt));
    return rows.map(toModelRuntime);
  });
}

export async function getModel(hackathonId: string, modelId: string): Promise<ModelRuntime | null> {
  return (await getModels(hackathonId)).find((m) => m.id === modelId) ?? null;
}

/** Hackathons contestants can currently see, newest first. */
export async function listVisibleHackathons(): Promise<HackathonRuntime[]> {
  return cached(kVisible, 20, async () => {
    const rows = await getDb()
      .select()
      .from(hackathons)
      .where(inArray(hackathons.status, VISIBLE_STATUSES as unknown as string[]))
      .orderBy(desc(hackathons.createdAt));
    return rows.map(toHackathonRuntime);
  });
}

/** True while any hackathon is in its lobby, running, or being judged. */
export async function anyHackathonRunning(now = Date.now()): Promise<boolean> {
  const visible = await listVisibleHackathons();
  return visible.some((h) => (RUNNING_STATUSES as readonly string[]).includes(effectiveStatus(h, now)));
}

/** The hackathon a project was created in, or null. Never changes for a project. */
export async function hackathonIdForProject(projectId: string): Promise<string | null> {
  const value = await cached(kProject(projectId), TTL, async () => {
    const [row] = await getDb()
      .select({ hackathonId: hackathonProjects.hackathonId })
      .from(hackathonProjects)
      .where(eq(hackathonProjects.projectId, projectId))
      .limit(1);
    return row?.hackathonId ?? "";
  });
  return value || null;
}

export function toParticipantRuntime(row: HackathonParticipant): ParticipantRuntime {
  return {
    id: row.id,
    userId: row.userId,
    status: row.status === "removed" ? "removed" : "active",
    displayName: row.displayName,
    budgetUsd: num(row.budgetUsd),
  };
}

export async function getParticipant(hackathonId: string, userId: string): Promise<ParticipantRuntime | null> {
  return cached(kParticipant(hackathonId, userId), TTL, async () => {
    const [row] = await getDb()
      .select()
      .from(hackathonParticipants)
      .where(and(eq(hackathonParticipants.hackathonId, hackathonId), eq(hackathonParticipants.userId, userId)))
      .limit(1);
    return row ? toParticipantRuntime(row) : null;
  });
}

/** How long a finished hackathon stays on its contestants' Hackathon tab. */
export const RESULTS_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The hackathon this user is in right now: the newest one they joined that
 * contestants can still see (a completed one for a week, so they can read the
 * results). Null when there is none.
 */
export async function currentEnrollment(
  userId: string,
  now = Date.now(),
): Promise<{ hackathon: HackathonRuntime; participant: ParticipantRuntime } | null> {
  const visible = await listVisibleHackathons();
  if (visible.length === 0) return null;
  const hackathonId = await cached(kEnrollment(userId), TTL, async () => {
    const rows = await getDb()
      .select({ hackathonId: hackathonParticipants.hackathonId })
      .from(hackathonParticipants)
      .where(
        and(
          eq(hackathonParticipants.userId, userId),
          inArray(hackathonParticipants.hackathonId, visible.map((h) => h.id)),
        ),
      )
      .orderBy(desc(hackathonParticipants.joinedAt));
    const joined = new Set(rows.map((r) => r.hackathonId));
    // `visible` is newest first; prefer one that is still going.
    const candidates = visible.filter((h) => joined.has(h.id));
    const going = candidates.find((h) => effectiveStatus(h, now) !== "complete");
    return (going ?? candidates[0])?.id ?? "";
  });
  if (!hackathonId) return null;
  const hackathon = visible.find((h) => h.id === hackathonId) ?? (await getHackathon(hackathonId));
  if (!hackathon) return null;
  if (effectiveStatus(hackathon, now) === "complete") {
    const finishedAt = hackathon.endsAt ?? hackathon.createdAt;
    if (now - finishedAt > RESULTS_VISIBLE_MS) return null;
  }
  const participant = await getParticipant(hackathon.id, userId);
  return participant ? { hackathon, participant } : null;
}

export async function countParticipants(hackathonId: string): Promise<number> {
  const [row] = await getDb()
    .select({ n: count() })
    .from(hackathonParticipants)
    .where(and(eq(hackathonParticipants.hackathonId, hackathonId), eq(hackathonParticipants.status, "active")));
  return Number(row?.n ?? 0);
}

/* --------------------------------- writing --------------------------------- */

export function generateJoinCode(): string {
  let code = "";
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) code += JOIN_CODE_ALPHABET[randomInt(JOIN_CODE_ALPHABET.length)];
  return code;
}

/** A code no hackathon uses (the unique index is the real guard; this avoids the retry). */
export async function freshJoinCode(): Promise<string> {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = generateJoinCode();
    const [taken] = await getDb().select({ id: hackathons.id }).from(hackathons).where(eq(hackathons.joinCode, code)).limit(1);
    if (!taken) return code;
  }
  return generateJoinCode();
}

export type HackathonEventType =
  | "joined"
  | "project_created"
  | "turn_started"
  | "submitted"
  | "announcement"
  | "status"
  | "model_changed"
  | "removed";

/** Append to the hackathon's feed. Never throws: the feed is not worth failing a request over. */
export async function logHackathonEvent(
  hackathonId: string,
  type: HackathonEventType,
  userId: string | null,
  data: Record<string, unknown> = {},
): Promise<void> {
  try {
    await getDb().insert(hackathonEvents).values({ hackathonId, type, userId, data });
  } catch (err) {
    console.error("[hackathon] failed to log event:", err);
  }
}

export type JoinResult =
  | { ok: true; hackathon: HackathonRuntime; participant: ParticipantRuntime; alreadyJoined: boolean }
  | { ok: false; reason: "bad_code" | "closed" | "full" | "removed" | "in_another"; message: string };

/**
 * Enter a hackathon with its code. One hackathon at a time: a user who is in
 * one that is still going can't join a second.
 */
export async function joinHackathon(userId: string, code: string, displayName: string | null): Promise<JoinResult> {
  const db = getDb();
  const [row] = await db.select().from(hackathons).where(eq(hackathons.joinCode, code)).limit(1);
  const status = row ? effectiveStatus(row) : null;
  if (!row || status === "draft") {
    return { ok: false, reason: "bad_code", message: "That code doesn't match a hackathon. Check it and try again." };
  }
  const hackathon = toHackathonRuntime(row);

  const [existing] = await db
    .select()
    .from(hackathonParticipants)
    .where(and(eq(hackathonParticipants.hackathonId, row.id), eq(hackathonParticipants.userId, userId)))
    .limit(1);
  if (existing) {
    if (existing.status === "removed") {
      return { ok: false, reason: "removed", message: "You were removed from this hackathon by its organizer." };
    }
    return { ok: true, hackathon, participant: toParticipantRuntime(existing), alreadyJoined: true };
  }

  if (!row.joinsOpen || status === "judging" || status === "complete" || status === "ended") {
    return { ok: false, reason: "closed", message: "This hackathon isn't taking new contestants." };
  }
  const current = await currentEnrollment(userId);
  if (current && current.hackathon.id !== row.id && effectiveStatus(current.hackathon) !== "complete") {
    return {
      ok: false,
      reason: "in_another",
      message: `You're already in ${current.hackathon.name}. You can join another once it's over.`,
    };
  }
  if (row.maxParticipants != null && (await countParticipants(row.id)) >= row.maxParticipants) {
    return { ok: false, reason: "full", message: "This hackathon is full." };
  }

  const [inserted] = await db
    .insert(hackathonParticipants)
    .values({ hackathonId: row.id, userId, displayName })
    .onConflictDoNothing()
    .returning();
  const participantRow =
    inserted ??
    (
      await db
        .select()
        .from(hackathonParticipants)
        .where(and(eq(hackathonParticipants.hackathonId, row.id), eq(hackathonParticipants.userId, userId)))
        .limit(1)
    )[0];
  // Two joins racing for the last place: the later one gives it back.
  if (inserted && row.maxParticipants != null && (await countParticipants(row.id)) > row.maxParticipants) {
    const [newest] = await db
      .select({ id: hackathonParticipants.id })
      .from(hackathonParticipants)
      .where(and(eq(hackathonParticipants.hackathonId, row.id), eq(hackathonParticipants.status, "active")))
      .orderBy(desc(hackathonParticipants.joinedAt), desc(hackathonParticipants.id))
      .limit(1);
    if (newest?.id === inserted.id) {
      await db.delete(hackathonParticipants).where(eq(hackathonParticipants.id, inserted.id));
      return { ok: false, reason: "full", message: "This hackathon is full." };
    }
  }
  await touchHackathon(row.id, { userIds: [userId] });
  if (inserted) await logHackathonEvent(row.id, "joined", userId, { name: displayName });
  return { ok: true, hackathon, participant: toParticipantRuntime(participantRow), alreadyJoined: !inserted };
}

/**
 * Called right after a project is created: if its creator is a contestant in
 * a hackathon whose clock is running, the project belongs to that hackathon.
 * Pass `known` when the caller already looked the hackathon up. Returns the
 * hackathon, or null. Never throws.
 */
export async function tagProjectIfInHackathon(
  projectId: string,
  creatorId: string,
  projectName: string,
  known?: HackathonRuntime | null,
): Promise<HackathonRuntime | null> {
  try {
    const current = known ?? (await liveHackathonFor(creatorId));
    if (!current) return null;
    await getDb()
      .insert(hackathonProjects)
      .values({ projectId, hackathonId: current.id, userId: creatorId })
      .onConflictDoNothing();
    await redis.del(kProject(projectId)).catch(() => 0);
    await logHackathonEvent(current.id, "project_created", creatorId, { projectId, name: projectName });
    return current;
  } catch (err) {
    console.error("[hackathon] failed to tag project:", err);
    return null;
  }
}

/** The hackathon whose clock is running (or paused) that this user is an active contestant in. */
export async function liveHackathonFor(userId: string, now = Date.now()): Promise<HackathonRuntime | null> {
  const current = await currentEnrollment(userId, now);
  if (!current || current.participant.status !== "active") return null;
  const status = effectiveStatus(current.hackathon, now);
  return status === "live" || status === "paused" ? current.hackathon : null;
}

/** Status changes go through here so the feed and caches stay right. */
export async function setHackathonStatus(
  id: string,
  patch: Partial<Pick<Hackathon, "status" | "startedAt" | "endsAt" | "pausedRemainingMs" | "durationMinutes">>,
  note?: { status: HackathonStatus; detail?: string },
): Promise<void> {
  await getDb().update(hackathons).set({ ...patch, updatedAt: new Date() }).where(eq(hackathons.id, id));
  await touchHackathon(id);
  if (note) await logHackathonEvent(id, "status", null, { status: note.status, ...(note.detail ? { detail: note.detail } : {}) });
}

/** Next sort position for a new lineup entry. */
export async function nextModelSortOrder(hackathonId: string): Promise<number> {
  const [row] = await getDb()
    .select({ max: sql<number>`coalesce(max(${hackathonModels.sortOrder}), -1)` })
    .from(hackathonModels)
    .where(eq(hackathonModels.hackathonId, hackathonId));
  return Number(row?.max ?? -1) + 1;
}
