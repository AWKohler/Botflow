/**
 * Everything the admin can change about a hackathon (server only). Each
 * function validates, writes, drops the caches (so contestants see it within
 * a poll) and, where contestants should know, adds to the feed.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import {
  hackathonModels,
  hackathonParticipants,
  hackathonScores,
  hackathons,
  simHosts,
  type HackathonAward,
  type HackathonSettings,
} from "@/db/schema";
import { decryptSecret, encryptSecret } from "@/lib/secrets";
import { deleteServiceCredentials } from "@/lib/user-credentials";
import { MODEL_CONFIGS, type EffortLevel, type ModelId } from "@/lib/agent/models";
import type { AgentBackend } from "@/lib/agent/backend-resolution";
import {
  EFFORT_LEVELS,
  HACKATHON_HARNESSES,
  HACKATHON_SOURCES,
  effectiveStatus,
  validateHackathonModelInput,
  type HackathonModelInput,
  type HackathonSource,
  type HackathonStatus,
} from "./shared";
import {
  freshJoinCode,
  logHackathonEvent,
  nextModelSortOrder,
  toHackathonRuntime,
  touchHackathon,
  type HackathonRuntime,
} from "./store";
import { DEFAULT_CRITERIA, loadHackathon } from "./admin";
import { hackathonPrincipal } from "./turn";

export type ActionFailure = { ok: false; status: number; error: string; fields?: Record<string, string> };
export type ActionResult<T = null> = { ok: true; value: T } | ActionFailure;

const DONE = { ok: true as const, value: null };
const fail = (status: number, error: string, fields?: Record<string, string>): ActionFailure => ({
  ok: false,
  status,
  error,
  ...(fields ? { fields } : {}),
});

/* --------------------------------- create ---------------------------------- */

const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  tagline: z.string().trim().max(160).nullish(),
  durationMinutes: z.number().int().min(5).max(7 * 24 * 60).default(180),
});

export async function createHackathon(adminId: string, raw: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = createSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "Give the hackathon a name and a length between 5 minutes and a week.");
  const { name, tagline, durationMinutes } = parsed.data;
  const db = getDb();
  // The unique index is the guard against two hackathons with one code.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const [row] = await db
        .insert(hackathons)
        .values({
          name,
          tagline: tagline || null,
          durationMinutes,
          joinCode: await freshJoinCode(),
          createdBy: adminId,
          settings: { allowPersonalModels: false, convexMode: "byoc", criteria: DEFAULT_CRITERIA },
          awards: [{ id: randomUUID(), title: "Winner", participantId: null, revealedAt: null }],
        })
        .returning({ id: hackathons.id });
      await touchHackathon(row.id);
      return { ok: true, value: { id: row.id } };
    } catch (err) {
      if (attempt === 3 || !/hackathons_join_code_unique|duplicate key/i.test(String(err))) throw err;
    }
  }
  return fail(500, "Couldn't create the hackathon.");
}

/* --------------------------------- settings -------------------------------- */

const usd = z.number().min(0).max(1_000_000).nullable();
const criterionSchema = z.object({
  id: z.string().trim().min(1).max(40),
  label: z.string().trim().min(1).max(40),
  max: z.number().min(1).max(100),
  weight: z.number().min(0).max(10),
});

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    tagline: z.string().trim().max(160).nullable(),
    brief: z.string().max(20_000).nullable(),
    durationMinutes: z.number().int().min(5).max(7 * 24 * 60),
    joinsOpen: z.boolean(),
    maxParticipants: z.number().int().min(1).max(10_000).nullable(),
    /** The admin confirmed contestants' code may run on an unsecured simulator host. */
    acknowledgeUnsecured: z.boolean(),
    settings: z
      .object({
        allowPersonalModels: z.boolean(),
        convexMode: z.enum(["byoc", "hackathon"]),
        platforms: z.enum(["web", "swift", "both"]),
        backend: z.enum(["optional", "required", "off"]),
        simHosts: z.array(z.string().uuid()).max(20),
        totalBudgetUsd: usd,
        perUserBudgetUsd: usd,
        criteria: z.array(criterionSchema).min(1).max(8),
        submissionsLocked: z.boolean(),
        defaultModelId: z.string().uuid().nullable(),
      })
      .partial(),
  })
  .partial()
  .strict();

export async function updateHackathon(id: string, raw: unknown): Promise<ActionResult> {
  const parsed = patchSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "Some of those settings aren't valid.");
  const current = await loadHackathon(id);
  if (!current) return fail(404, "Not found");
  const patch = parsed.data;
  const status = effectiveStatus(current);

  if (patch.durationMinutes !== undefined && patch.durationMinutes !== current.durationMinutes) {
    // Once the clock has started its length is changed by adding or removing time.
    if (status !== "draft" && status !== "open") {
      return fail(409, "The clock has started. Add or remove time instead of changing the length.");
    }
  }
  let settings: HackathonSettings = current.settings;
  if (patch.settings) {
    settings = { ...current.settings, ...patch.settings };
    if (patch.settings.criteria) {
      const ids = new Set(patch.settings.criteria.map((c) => c.id));
      if (ids.size !== patch.settings.criteria.length) return fail(400, "Each judging criterion needs its own name.");
    }
    if (patch.settings.defaultModelId) {
      const [model] = await getDb()
        .select({ id: hackathonModels.id })
        .from(hackathonModels)
        .where(and(eq(hackathonModels.id, patch.settings.defaultModelId), eq(hackathonModels.hackathonId, id)))
        .limit(1);
      if (!model) return fail(400, "That model isn't in this hackathon's lineup.");
    }
    if (patch.settings.simHosts) {
      const ids = [...new Set(patch.settings.simHosts.map((h) => h.toLowerCase()))];
      const rows = ids.length
        ? await getDb().select({ id: simHosts.id, runtime: simHosts.runtime }).from(simHosts).where(inArray(simHosts.id, ids))
        : [];
      if (rows.length !== ids.length) return fail(400, "One of those simulator hosts no longer exists. Reload and try again.");
      // Unsecured hosts compile and run contestants' code on the Mac itself.
      const before = new Set(current.settings.simHosts ?? []);
      const addsUnsecured = rows.some((r) => r.runtime === "unsecure" && !before.has(r.id));
      if (addsUnsecured && !patch.acknowledgeUnsecured) {
        return fail(409, "That host runs contestants' code outside a VM. Confirm the unsecured runtime warning to use it.");
      }
      settings = { ...settings, simHosts: ids };
    }
  }
  await getDb()
    .update(hackathons)
    .set({
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.tagline !== undefined ? { tagline: patch.tagline || null } : {}),
      ...(patch.brief !== undefined ? { brief: patch.brief || null } : {}),
      ...(patch.durationMinutes !== undefined ? { durationMinutes: patch.durationMinutes } : {}),
      ...(patch.joinsOpen !== undefined ? { joinsOpen: patch.joinsOpen } : {}),
      ...(patch.maxParticipants !== undefined ? { maxParticipants: patch.maxParticipants } : {}),
      ...(patch.settings ? { settings } : {}),
      updatedAt: new Date(),
    })
    .where(eq(hackathons.id, id));
  await touchHackathon(id);
  return DONE;
}

export async function deleteHackathon(id: string): Promise<ActionResult> {
  const current = await loadHackathon(id);
  if (!current) return fail(404, "Not found");
  const status = effectiveStatus(current);
  if (status === "live" || status === "paused") {
    return fail(409, "End the hackathon before deleting it.");
  }
  const users = await getDb()
    .select({ userId: hackathonParticipants.userId })
    .from(hackathonParticipants)
    .where(eq(hackathonParticipants.hackathonId, id));
  await getDb().delete(hackathons).where(eq(hackathons.id, id));
  await deleteServiceCredentials(hackathonPrincipal(id)).catch(() => {});
  await touchHackathon(id, { userIds: users.map((u) => u.userId) });
  return DONE;
}

/* ---------------------------------- clock ---------------------------------- */

const controlSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("open") }),
  z.object({ action: z.literal("start") }),
  z.object({ action: z.literal("pause") }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("extend"), minutes: z.number().int().min(-24 * 60).max(24 * 60) }),
  z.object({ action: z.literal("end") }),
  z.object({ action: z.literal("judging") }),
  z.object({ action: z.literal("reopen_submissions") }),
  z.object({ action: z.literal("complete") }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("back_to_draft") }),
  z.object({ action: z.literal("regenerate_code") }),
  z.object({ action: z.literal("announce"), text: z.string().trim().min(1).max(280) }),
  z.object({ action: z.literal("clear_announcement") }),
]);

export type ControlAction = z.infer<typeof controlSchema>;

const NOT_NOW = (what: string, status: HackathonStatus) => fail(409, `Can't ${what} while the hackathon is ${status === "live" ? "live" : status}.`);

/**
 * Move the hackathon through its life: lobby, clock, judging, results.
 * Contestants see every change on their next poll.
 */
export async function controlHackathon(id: string, raw: unknown): Promise<ActionResult> {
  const parsed = controlSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "Unknown action.");
  const input = parsed.data;
  const current = await loadHackathon(id);
  if (!current) return fail(404, "Not found");
  const status = effectiveStatus(current);
  const now = Date.now();
  const db = getDb();
  const set = async (patch: Partial<typeof hackathons.$inferInsert>, note?: { status: HackathonStatus; detail?: string }) => {
    await db.update(hackathons).set({ ...patch, updatedAt: new Date() }).where(eq(hackathons.id, id));
    await touchHackathon(id);
    if (note) await logHackathonEvent(id, "status", null, note);
  };

  switch (input.action) {
    case "open":
      if (status !== "draft") return NOT_NOW("open the lobby", status);
      await set({ status: "open" }, { status: "open" });
      return DONE;

    case "back_to_draft":
      if (status !== "open") return NOT_NOW("go back to a draft", status);
      await set({ status: "draft" });
      return DONE;

    case "start": {
      if (status !== "draft" && status !== "open") return NOT_NOW("start the clock", status);
      await set(
        {
          status: "live",
          startedAt: new Date(now),
          endsAt: new Date(now + current.durationMinutes * 60_000),
          pausedRemainingMs: null,
        },
        { status: "live" },
      );
      return DONE;
    }

    case "pause": {
      if (status !== "live") return NOT_NOW("pause", status);
      await set(
        { status: "paused", pausedRemainingMs: Math.max(0, (current.endsAt ?? now) - now) },
        { status: "paused" },
      );
      return DONE;
    }

    case "resume": {
      if (status !== "paused") return NOT_NOW("resume", status);
      await set(
        { status: "live", endsAt: new Date(now + Math.max(0, current.pausedRemainingMs ?? 0)), pausedRemainingMs: null },
        { status: "live", detail: "resumed" },
      );
      return DONE;
    }

    case "extend": {
      const deltaMs = input.minutes * 60_000;
      if (input.minutes === 0) return DONE;
      const detail = `${input.minutes > 0 ? "+" : ""}${input.minutes} min`;
      // The length of the build window follows, so the progress bar stays honest.
      const durationMinutes = Math.max(1, current.durationMinutes + input.minutes);
      if (status === "paused") {
        const remaining = (current.pausedRemainingMs ?? 0) + deltaMs;
        if (remaining <= 0) return fail(409, "That would take more time off than is left.");
        await set({ pausedRemainingMs: remaining, durationMinutes }, { status: "paused", detail });
        return DONE;
      }
      if (status === "live") {
        const end = (current.endsAt ?? now) + deltaMs;
        if (end <= now) return fail(409, "That would take more time off than is left. End the hackathon instead.");
        await set({ endsAt: new Date(end), durationMinutes }, { status: "live", detail });
        return DONE;
      }
      if (status === "ended") {
        // Time ran out (or it was ended) and the admin gives more: the clock runs again.
        if (input.minutes < 0) return fail(409, "The clock has already stopped.");
        await set(
          { status: "live", endsAt: new Date(now + deltaMs), pausedRemainingMs: null, durationMinutes },
          { status: "live", detail },
        );
        return DONE;
      }
      return NOT_NOW("change the time", status);
    }

    case "end": {
      if (status !== "live" && status !== "paused") return NOT_NOW("end it", status);
      await set({ status: "ended", endsAt: new Date(now), pausedRemainingMs: null }, { status: "ended" });
      return DONE;
    }

    case "judging": {
      if (status !== "ended") return NOT_NOW("start judging", status);
      await set(
        { status: "judging", settings: { ...current.settings, submissionsLocked: true } },
        { status: "judging" },
      );
      return DONE;
    }

    case "reopen_submissions": {
      if (status !== "judging") return NOT_NOW("reopen submissions", status);
      await set({ status: "ended", settings: { ...current.settings, submissionsLocked: false } }, { status: "ended", detail: "submissions reopened" });
      return DONE;
    }

    case "complete": {
      if (status !== "judging" && status !== "ended") return NOT_NOW("announce results", status);
      await set({ status: "complete", settings: { ...current.settings, submissionsLocked: true } }, { status: "complete" });
      return DONE;
    }

    case "reopen": {
      if (status !== "complete") return NOT_NOW("go back to judging", status);
      await set({ status: "judging" });
      return DONE;
    }

    case "regenerate_code": {
      await set({ joinCode: await freshJoinCode() });
      return DONE;
    }

    case "announce": {
      const announcement = { id: randomUUID(), text: input.text, at: new Date(now).toISOString() };
      await set({ announcement });
      await logHackathonEvent(id, "announcement", null, { text: input.text });
      return DONE;
    }

    case "clear_announcement":
      await set({ announcement: null });
      return DONE;
  }
}

/* --------------------------------- lineup ---------------------------------- */

const nullableText = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null));
const nullableNumber = z.number().nullish().transform((v) => (v == null ? null : v));

const modelSchema = z.object({
  label: z.string().max(200),
  glyph: z
    .string()
    .max(100_000)
    .nullish()
    .transform((v) => (v && v.trim() ? v.trim() : null)),
  description: nullableText(400),
  enabled: z.boolean().default(true),
  harness: z.enum(HACKATHON_HARNESSES),
  source: z.enum(HACKATHON_SOURCES),
  baseModelId: nullableText(100),
  apiModelId: z.string().max(400).default(""),
  effort: z
    .enum(EFFORT_LEVELS as unknown as [EffortLevel, ...EffortLevel[]])
    .nullish()
    .transform((v) => v ?? null),
  endpointBaseUrl: nullableText(600),
  endpointApiKey: z.string().max(2_000).nullish(),
  viaRelay: z.boolean().default(false),
  contextTokens: nullableNumber,
  supportsImages: z.boolean().default(true),
  priceInput: nullableNumber,
  priceCachedInput: nullableNumber,
  priceOutput: nullableNumber,
  budgetUsd: nullableNumber,
  perUserBudgetUsd: nullableNumber,
});

/** Make an entry consistent with its source before it is checked and stored. */
function normalizeModelInput(input: HackathonModelInput): HackathonModelInput {
  const out = { ...input, label: input.label.trim(), apiModelId: input.apiModelId.trim() };
  const base = out.baseModelId && out.baseModelId in MODEL_CONFIGS ? MODEL_CONFIGS[out.baseModelId as ModelId] : null;
  if (out.source === "platform") {
    // A Botflow key serves exactly the Botflow model: its id, its prices.
    if (base) out.apiModelId = base.apiModelId;
    out.endpointBaseUrl = null;
    out.endpointApiKey = null;
    out.priceInput = out.priceCachedInput = out.priceOutput = null;
  } else if (out.source === "endpoint") {
    out.endpointBaseUrl = out.endpointBaseUrl?.replace(/\/+$/, "") ?? null;
  } else {
    // A plan: the model defaults to the Botflow model picked, priced as it.
    if (!out.apiModelId && base) out.apiModelId = base.apiModelId;
    out.endpointBaseUrl = null;
    out.endpointApiKey = null;
  }
  return out;
}

const text = (n: number | null) => (n == null ? null : String(n));

function modelColumns(input: HackathonModelInput) {
  return {
    label: input.label,
    glyph: input.glyph,
    description: input.description,
    enabled: input.enabled,
    harness: input.harness,
    source: input.source,
    baseModelId: input.baseModelId,
    apiModelId: input.apiModelId,
    effort: input.effort,
    endpointBaseUrl: input.endpointBaseUrl,
    viaRelay: input.viaRelay,
    contextTokens: input.contextTokens,
    supportsImages: input.supportsImages,
    priceInput: text(input.priceInput),
    priceCachedInput: text(input.priceCachedInput),
    priceOutput: text(input.priceOutput),
    budgetUsd: text(input.budgetUsd),
    perUserBudgetUsd: text(input.perUserBudgetUsd),
  };
}

export async function createModel(hackathonId: string, raw: unknown): Promise<ActionResult<{ id: string }>> {
  const parsed = modelSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "That model isn't valid.");
  if (!(await loadHackathon(hackathonId))) return fail(404, "Not found");
  const input = normalizeModelInput(parsed.data as HackathonModelInput);
  const errors = validateHackathonModelInput(input);
  if (Object.keys(errors).length) return fail(400, "Check the highlighted fields.", errors);
  const [row] = await getDb()
    .insert(hackathonModels)
    .values({
      hackathonId,
      ...modelColumns(input),
      endpointApiKeyEnc: input.endpointApiKey ? encryptSecret(input.endpointApiKey) : null,
      sortOrder: await nextModelSortOrder(hackathonId),
    })
    .returning({ id: hackathonModels.id });
  await touchHackathon(hackathonId);
  return { ok: true, value: { id: row.id } };
}

/**
 * Change an entry. Only the fields sent change; the endpoint key is kept
 * unless a new one (or an empty one, to remove it) is sent. This is the hot
 * swap: threads on the entry use what it is now from their next request.
 */
export async function updateModel(hackathonId: string, modelId: string, raw: unknown): Promise<ActionResult> {
  const parsed = modelSchema.partial().safeParse(raw);
  if (!parsed.success) return fail(400, "That change isn't valid.");
  const db = getDb();
  const [row] = await db
    .select()
    .from(hackathonModels)
    .where(and(eq(hackathonModels.id, modelId), eq(hackathonModels.hackathonId, hackathonId)))
    .limit(1);
  if (!row) return fail(404, "Not found");
  const num = (v: string | null) => (v == null || v === "" ? null : Number(v));
  const existing: HackathonModelInput = {
    label: row.label,
    glyph: row.glyph,
    description: row.description,
    enabled: row.enabled,
    harness: row.harness as AgentBackend,
    source: row.source as HackathonSource,
    baseModelId: row.baseModelId,
    apiModelId: row.apiModelId,
    effort: row.effort as EffortLevel | null,
    endpointBaseUrl: row.endpointBaseUrl,
    viaRelay: row.viaRelay,
    contextTokens: row.contextTokens,
    supportsImages: row.supportsImages,
    priceInput: num(row.priceInput),
    priceCachedInput: num(row.priceCachedInput),
    priceOutput: num(row.priceOutput),
    budgetUsd: num(row.budgetUsd),
    perUserBudgetUsd: num(row.perUserBudgetUsd),
  };
  const sent = Object.fromEntries(Object.entries(parsed.data).filter(([key]) => key in (raw as object)));
  const input = normalizeModelInput({ ...existing, ...sent } as HackathonModelInput);
  const errors = validateHackathonModelInput(input);
  if (Object.keys(errors).length) return fail(400, "Check the highlighted fields.", errors);

  const keyPatch =
    input.source !== "endpoint"
      ? { endpointApiKeyEnc: null }
      : "endpointApiKey" in sent
        ? { endpointApiKeyEnc: input.endpointApiKey ? encryptSecret(input.endpointApiKey) : null }
        : {};
  await db
    .update(hackathonModels)
    .set({ ...modelColumns(input), ...keyPatch, updatedAt: new Date() })
    .where(eq(hackathonModels.id, modelId));
  await touchHackathon(hackathonId);

  const served = (m: { harness: string; source: string; apiModelId: string; endpointBaseUrl: string | null }) =>
    `${m.harness}|${m.source}|${m.apiModelId}|${m.endpointBaseUrl ?? ""}`;
  if (row.enabled !== input.enabled) {
    await logHackathonEvent(hackathonId, "model_changed", null, { label: input.label, change: input.enabled ? "on" : "off" });
  } else if (served(row) !== served(input)) {
    await logHackathonEvent(hackathonId, "model_changed", null, { label: input.label, change: "swapped" });
  }
  return DONE;
}

export async function deleteModel(hackathonId: string, modelId: string): Promise<ActionResult> {
  const db = getDb();
  const deleted = await db
    .delete(hackathonModels)
    .where(and(eq(hackathonModels.id, modelId), eq(hackathonModels.hackathonId, hackathonId)))
    .returning({ id: hackathonModels.id });
  if (deleted.length === 0) return fail(404, "Not found");
  const current = await loadHackathon(hackathonId);
  if (current?.settings.defaultModelId === modelId) {
    await db
      .update(hackathons)
      .set({ settings: { ...current.settings, defaultModelId: null }, updatedAt: new Date() })
      .where(eq(hackathons.id, hackathonId));
  }
  await touchHackathon(hackathonId);
  return DONE;
}

export async function reorderModels(hackathonId: string, raw: unknown): Promise<ActionResult> {
  const parsed = z.object({ order: z.array(z.string().uuid()).max(200) }).safeParse(raw);
  if (!parsed.success) return fail(400, "Invalid order.");
  const db = getDb();
  const rows = await db
    .select({ id: hackathonModels.id })
    .from(hackathonModels)
    .where(eq(hackathonModels.hackathonId, hackathonId));
  const known = new Set(rows.map((r) => r.id));
  const order = parsed.data.order.filter((id) => known.has(id));
  // Entries the list left out keep their relative order after the listed ones.
  const rest = rows.map((r) => r.id).filter((id) => !order.includes(id));
  await Promise.all(
    [...order, ...rest].map((id, index) =>
      db.update(hackathonModels).set({ sortOrder: index }).where(eq(hackathonModels.id, id)),
    ),
  );
  await touchHackathon(hackathonId);
  return DONE;
}

/* ----------------------------------- relay --------------------------------- */

/** Where the admin's computer is reached. The URL must be one Botflow's servers can open. */
export async function saveRelay(hackathonId: string, raw: unknown): Promise<ActionResult<{ secret: string | null }>> {
  const parsed = z.object({ url: z.string().trim().max(500).nullable(), rotate: z.boolean().optional() }).safeParse(raw);
  if (!parsed.success) return fail(400, "Invalid relay address.");
  const current = await loadHackathon(hackathonId);
  if (!current) return fail(404, "Not found");
  let url = parsed.data.url ? parsed.data.url.replace(/\/+$/, "") : null;
  if (url) {
    let target: URL | null = null;
    try {
      target = new URL(url);
    } catch {
      target = null;
    }
    if (!target || (target.protocol !== "https:" && target.protocol !== "http:") || target.username || target.search || target.hash) {
      return fail(400, "Enter the relay's address, starting with https://.");
    }
    url = target.toString().replace(/\/+$/, "");
  }
  // The secret is made here and shown once; the companion is started with it.
  const needSecret = Boolean(url) && (parsed.data.rotate || !current.relaySecretEnc);
  const secret = needSecret ? `bfrelay_${randomBytes(24).toString("base64url")}` : null;
  await getDb()
    .update(hackathons)
    .set({
      relayUrl: url,
      ...(secret ? { relaySecretEnc: encryptSecret(secret) } : {}),
      ...(url ? {} : { relaySecretEnc: null }),
      updatedAt: new Date(),
    })
    .where(eq(hackathons.id, hackathonId));
  await touchHackathon(hackathonId);
  return { ok: true, value: { secret } };
}

/** Ask the companion on the admin's computer whether it is there and shares our secret. */
export async function testRelay(hackathon: HackathonRuntime): Promise<{ ok: boolean; message: string; latencyMs?: number }> {
  const secret = decryptSecret(hackathon.relaySecretEnc);
  if (!hackathon.relayUrl || !secret) return { ok: false, message: "No relay is set up yet." };
  const started = Date.now();
  try {
    const res = await fetch(`${hackathon.relayUrl.replace(/\/+$/, "")}/health`, {
      headers: { "x-botflow-relay-secret": secret },
      signal: AbortSignal.timeout(8_000),
      redirect: "manual",
    });
    const latencyMs = Date.now() - started;
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: "The relay answered but refused the secret. Restart the companion with the current one.", latencyMs };
    }
    const body = (await res.json().catch(() => null)) as { ok?: boolean; name?: string; version?: string } | null;
    if (!res.ok || !body?.ok) return { ok: false, message: `The address answered (HTTP ${res.status}), but not as the Botflow companion.`, latencyMs };
    return { ok: true, message: `Connected to ${body.name ?? "the companion"}${body.version ? ` ${body.version}` : ""}.`, latencyMs };
  } catch (err) {
    const reason = err instanceof Error && err.name === "TimeoutError" ? "It didn't answer within 8 seconds." : "It couldn't be reached.";
    return { ok: false, message: `${reason} Check that the companion is running and the address is open to the internet (Tailscale Funnel).` };
  }
}

/* ------------------------------- participants ------------------------------ */

const participantSchema = z
  .object({
    status: z.enum(["active", "removed"]),
    budgetUsd: usd,
    displayName: z.string().trim().min(1).max(60),
  })
  .partial()
  .strict();

export async function updateParticipant(hackathonId: string, participantId: string, raw: unknown): Promise<ActionResult> {
  const parsed = participantSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "That change isn't valid.");
  const db = getDb();
  const [row] = await db
    .select()
    .from(hackathonParticipants)
    .where(and(eq(hackathonParticipants.id, participantId), eq(hackathonParticipants.hackathonId, hackathonId)))
    .limit(1);
  if (!row) return fail(404, "Not found");
  const patch = parsed.data;
  await db
    .update(hackathonParticipants)
    .set({
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.budgetUsd !== undefined ? { budgetUsd: patch.budgetUsd == null ? null : String(patch.budgetUsd) } : {}),
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
    })
    .where(eq(hackathonParticipants.id, participantId));
  await touchHackathon(hackathonId, { userIds: [row.userId] });
  if (patch.status === "removed" && row.status !== "removed") {
    await logHackathonEvent(hackathonId, "removed", row.userId, {});
  }
  return DONE;
}

/* ---------------------------------- judging -------------------------------- */

const judgingSchema = z
  .object({
    scores: z
      .array(
        z.object({
          participantId: z.string().uuid(),
          criterionId: z.string().min(1).max(40),
          judge: z.string().trim().min(1).max(40).default("Judge"),
          score: z.number().min(0).max(100).nullable(),
        }),
      )
      .max(500),
    awards: z
      .array(
        z.object({
          id: z.string().min(1).max(60),
          title: z.string().trim().min(1).max(60),
          participantId: z.string().uuid().nullable(),
          revealedAt: z.string().nullish(),
        }),
      )
      .max(12),
    /** Reveal (or hide again) one award's winner to contestants. */
    reveal: z.object({ awardId: z.string(), revealed: z.boolean() }),
  })
  .partial()
  .strict();

export async function updateJudging(hackathonId: string, raw: unknown): Promise<ActionResult> {
  const parsed = judgingSchema.safeParse(raw);
  if (!parsed.success) return fail(400, "That isn't valid.");
  const current = await loadHackathon(hackathonId);
  if (!current) return fail(404, "Not found");
  const db = getDb();
  const input = parsed.data;
  const criteria = current.settings.criteria?.length ? current.settings.criteria : DEFAULT_CRITERIA;

  if (input.scores?.length) {
    const ids = [...new Set(input.scores.map((s) => s.participantId))];
    const known = await db
      .select({ id: hackathonParticipants.id })
      .from(hackathonParticipants)
      .where(and(eq(hackathonParticipants.hackathonId, hackathonId), inArray(hackathonParticipants.id, ids)));
    const valid = new Set(known.map((k) => k.id));
    for (const s of input.scores) {
      const criterion = criteria.find((c) => c.id === s.criterionId);
      if (!valid.has(s.participantId) || !criterion) return fail(400, "That score doesn't match a submission and criterion.");
      if (s.score == null) {
        await db
          .delete(hackathonScores)
          .where(
            and(
              eq(hackathonScores.participantId, s.participantId),
              eq(hackathonScores.criterionId, s.criterionId),
              eq(hackathonScores.judge, s.judge),
            ),
          );
        continue;
      }
      const score = String(Math.min(criterion.max, s.score));
      await db
        .insert(hackathonScores)
        .values({ hackathonId, participantId: s.participantId, criterionId: s.criterionId, judge: s.judge, score })
        .onConflictDoUpdate({
          target: [hackathonScores.participantId, hackathonScores.criterionId, hackathonScores.judge],
          set: { score, updatedAt: new Date() },
        });
    }
  }

  let awards: HackathonAward[] | null = null;
  if (input.awards) {
    const winners = input.awards.map((a) => a.participantId).filter((v): v is string => Boolean(v));
    if (winners.length) {
      const known = await db
        .select({ id: hackathonParticipants.id })
        .from(hackathonParticipants)
        .where(and(eq(hackathonParticipants.hackathonId, hackathonId), inArray(hackathonParticipants.id, winners)));
      if (known.length !== new Set(winners).size) return fail(400, "A winner must be one of this hackathon's contestants.");
    }
    const before = new Map(current.awards.map((a) => [a.id, a]));
    // A winner stays revealed only while it is the same winner.
    awards = input.awards.map((a) => {
      const was = before.get(a.id);
      const revealedAt = was && was.participantId === a.participantId ? (was.revealedAt ?? null) : null;
      return { id: a.id, title: a.title, participantId: a.participantId, revealedAt };
    });
  }
  if (input.reveal) {
    const list = awards ?? current.awards;
    const award = list.find((a) => a.id === input.reveal!.awardId);
    if (!award) return fail(404, "That award doesn't exist.");
    if (input.reveal.revealed && !award.participantId) return fail(409, "Pick a winner for this award first.");
    awards = list.map((a) =>
      a.id === award.id ? { ...a, revealedAt: input.reveal!.revealed ? new Date().toISOString() : null } : a,
    );
  }
  if (awards) {
    await db.update(hackathons).set({ awards, updatedAt: new Date() }).where(eq(hackathons.id, hackathonId));
  }
  await touchHackathon(hackathonId);
  return DONE;
}

/** For callers that need the hackathon row itself after a change. */
export async function reloadHackathon(id: string): Promise<HackathonRuntime | null> {
  const [row] = await getDb().select().from(hackathons).where(eq(hackathons.id, id)).limit(1);
  return row ? toHackathonRuntime(row) : null;
}
