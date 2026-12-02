/**
 * What hackathon models cost, and the budgets that stop them.
 *
 * Every metered response from a hackathon model is priced at list price in
 * millionths of a dollar ("micros"), whoever paid: a plan-covered request has
 * a price too, so the admin can see what the plans saved. Two things are kept:
 *   - the ledger (hackathon_usage, hackathon_usage_buckets): durable, read by
 *     the admin's usage views;
 *   - running totals in Redis, which is what budgets are checked against on
 *     every request. They are rebuilt from the ledger if Redis loses them.
 *
 * Budgets: an entry can have a cap for everyone together and one per
 * contestant (both count its list price, plan or not); the hackathon can have
 * a real-money cap overall and per contestant (plan usage doesn't count).
 */
import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { hackathonUsage, hackathonUsageBuckets } from "@/db/schema";
import { redis } from "@/lib/redis";
import { pricingForRequest } from "@/lib/credits";
import type { ModelId } from "@/lib/agent/models";
import type { ObservedUsage } from "@/lib/agent/llm-proxy/usage-meter";
import { fundingForSource, type HackathonFunding } from "./shared";
import type { HackathonRuntime, ModelRuntime, ParticipantRuntime } from "./store";

/** 1 credit is one MiniMax input token at $0.30 per million (credits.ts BASE_PRICE). */
const MICROS_PER_CREDIT = 0.3;

export const MICROS_PER_USD = 1_000_000;

export function usdToMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}

export function microsToUsd(micros: number): number {
  return micros / MICROS_PER_USD;
}

/** Whether an entry has a price at all (a free-form model with no prices is free). */
export function entryIsPriced(entry: Pick<ModelRuntime, "baseModelId" | "priceInput" | "priceOutput" | "priceCachedInput">): boolean {
  return entry.priceInput != null || entry.priceOutput != null || entry.priceCachedInput != null || entry.baseModelId != null;
}

/**
 * List price of one request, in micros. The admin's own prices win; otherwise
 * the entry is priced as its Botflow model (long-context tiers included, so
 * pass one request's usage, never a sum).
 */
export function requestCostMicros(
  entry: Pick<ModelRuntime, "baseModelId" | "priceInput" | "priceOutput" | "priceCachedInput">,
  usage: Pick<ObservedUsage, "inputTokens" | "outputTokens" | "cachedReadTokens" | "cacheWriteTokens">,
  /** A Botflow model the response actually came from, when it differs from the entry's. */
  observedModelId?: ModelId | null,
): number {
  const uncached = Math.max(0, usage.inputTokens - usage.cachedReadTokens - usage.cacheWriteTokens);
  if (entry.priceInput != null || entry.priceOutput != null || entry.priceCachedInput != null) {
    const input = entry.priceInput ?? 0;
    const cached = entry.priceCachedInput ?? input;
    const output = entry.priceOutput ?? 0;
    // $ per million tokens × tokens = millionths of a dollar.
    return Math.round(
      uncached * input + usage.cacheWriteTokens * input + usage.cachedReadTokens * cached + usage.outputTokens * output,
    );
  }
  const model = observedModelId ?? entry.baseModelId;
  if (!model) return 0;
  // Priced straight from the per-token rates (credits per token × the dollar
  // value of a credit), not through whole credits: rounding twice would
  // drift a micro-dollar per request.
  const rates = pricingForRequest(model, uncached + usage.cachedReadTokens + usage.cacheWriteTokens);
  return Math.round(
    (uncached * rates.input +
      usage.cachedReadTokens * rates.cachedInput +
      usage.outputTokens * rates.output +
      usage.cacheWriteTokens * (rates.cacheWrite ?? rates.input)) *
      MICROS_PER_CREDIT,
  );
}

/* ------------------------------ running totals ----------------------------- */

const SPEND_TTL = 60 * 60 * 24 * 45;
const kReal = (h: string) => `hk:spend:${h}:real`;
const kUser = (h: string, u: string) => `hk:spend:${h}:u:${u}`;
const kModel = (h: string, m: string) => `hk:spend:${h}:m:${m}`;
const kModelUser = (h: string, m: string, u: string) => `hk:spend:${h}:mu:${m}:${u}`;
const kHydrated = (h: string) => `hk:spend:${h}:ready`;

/**
 * Rebuild the running totals from the ledger when Redis doesn't have them
 * (a flush, or a fresh Redis). Runs before any increment, so a total is only
 * ever created here or after it; `nx` keeps a concurrent rebuild from
 * overwriting increments that landed in between.
 */
async function ensureHydrated(hackathonId: string): Promise<void> {
  let ready: unknown;
  try {
    ready = await redis.get(kHydrated(hackathonId));
  } catch {
    return; // no Redis: budgets can't be enforced; requests go through
  }
  if (ready) return;
  const rows = await getDb()
    .select({
      userId: hackathonUsage.userId,
      modelId: hackathonUsage.modelId,
      funding: hackathonUsage.funding,
      costMicros: hackathonUsage.costMicros,
    })
    .from(hackathonUsage)
    .where(eq(hackathonUsage.hackathonId, hackathonId));
  const totals = new Map<string, number>();
  const add = (key: string, micros: number) => totals.set(key, (totals.get(key) ?? 0) + micros);
  for (const row of rows) {
    add(kModel(hackathonId, row.modelId), row.costMicros);
    add(kModelUser(hackathonId, row.modelId, row.userId), row.costMicros);
    if (row.funding === "api") {
      add(kReal(hackathonId), row.costMicros);
      add(kUser(hackathonId, row.userId), row.costMicros);
    }
  }
  await Promise.all(
    [...totals].map(([key, micros]) => redis.set(key, micros, { nx: true, ex: SPEND_TTL }).catch(() => null)),
  );
  await redis.set(kHydrated(hackathonId), 1, { ex: SPEND_TTL }).catch(() => null);
}

export type BudgetScope = "model" | "model_user" | "total" | "user";

export interface BudgetLimits {
  /** micros; null = no cap */
  model: number | null;
  model_user: number | null;
  total: number | null;
  user: number | null;
}

export function budgetLimits(
  hackathon: Pick<HackathonRuntime, "settings">,
  entry: Pick<ModelRuntime, "budgetUsd" | "perUserBudgetUsd" | "source">,
  participant: Pick<ParticipantRuntime, "budgetUsd"> | null,
): BudgetLimits {
  const real = fundingForSource(entry.source) === "api";
  const cap = (usd: number | null | undefined) => (usd == null ? null : usdToMicros(usd));
  return {
    model: cap(entry.budgetUsd),
    model_user: cap(entry.perUserBudgetUsd),
    total: real ? cap(hackathon.settings.totalBudgetUsd) : null,
    user: real ? cap(participant?.budgetUsd ?? hackathon.settings.perUserBudgetUsd) : null,
  };
}

const SCOPES: BudgetScope[] = ["model", "model_user", "total", "user"];

function scopeKey(scope: BudgetScope, hackathonId: string, modelId: string, userId: string): string {
  if (scope === "model") return kModel(hackathonId, modelId);
  if (scope === "model_user") return kModelUser(hackathonId, modelId, userId);
  if (scope === "total") return kReal(hackathonId);
  return kUser(hackathonId, userId);
}

/** Which totals a request on this entry moves: the entry's always, the real-money ones only when it costs real money. */
function scopesFor(funding: HackathonFunding): BudgetScope[] {
  return funding === "api" ? SCOPES : ["model", "model_user"];
}

export const BUDGET_MESSAGE: Record<BudgetScope, (label: string) => string> = {
  model: (label) => `The hackathon's budget for ${label} is used up. Pick another model.`,
  model_user: (label) => `You've used your share of ${label} for this hackathon. Pick another model.`,
  total: () => "The hackathon's model budget is used up. Ask the organizer, or pick a model that isn't billed.",
  user: () => "You've used your model budget for this hackathon. Ask the organizer, or pick a model that isn't billed.",
};

/**
 * Which budget, if any, is already used up for this contestant on this
 * entry. A read: nothing is reserved. Used before a turn starts and to grey
 * out entries in the picker.
 */
export async function exhaustedBudget(
  hackathonId: string,
  userId: string,
  entry: Pick<ModelRuntime, "id" | "source">,
  limits: BudgetLimits,
): Promise<BudgetScope | null> {
  const scopes = scopesFor(fundingForSource(entry.source)).filter((s) => limits[s] != null);
  if (scopes.length === 0) return null;
  await ensureHydrated(hackathonId);
  let values: (number | string | null)[];
  try {
    values = await redis.mget<(number | string | null)[]>(...scopes.map((s) => scopeKey(s, hackathonId, entry.id, userId)));
  } catch {
    return null;
  }
  for (let i = 0; i < scopes.length; i++) {
    if (Number(values[i] ?? 0) >= (limits[scopes[i]] as number)) return scopes[i];
  }
  return null;
}

/** The entries with a used-up budget for this contestant, in one round trip. */
export async function exhaustedEntries(
  hackathon: Pick<HackathonRuntime, "id" | "settings">,
  participant: Pick<ParticipantRuntime, "userId" | "budgetUsd">,
  entries: Pick<ModelRuntime, "id" | "source" | "budgetUsd" | "perUserBudgetUsd">[],
): Promise<Set<string>> {
  const checks: { entryId: string; key: string; limit: number }[] = [];
  for (const entry of entries) {
    const limits = budgetLimits(hackathon, entry, participant);
    for (const scope of scopesFor(fundingForSource(entry.source))) {
      const limit = limits[scope];
      if (limit != null) checks.push({ entryId: entry.id, key: scopeKey(scope, hackathon.id, entry.id, participant.userId), limit });
    }
  }
  const out = new Set<string>();
  if (checks.length === 0) return out;
  await ensureHydrated(hackathon.id);
  const keys = [...new Set(checks.map((c) => c.key))];
  const values = await redis.mget<(number | string | null)[]>(...keys);
  const byKey = new Map(keys.map((k, i) => [k, Number(values[i] ?? 0)]));
  for (const check of checks) {
    if ((byKey.get(check.key) ?? 0) >= check.limit) out.add(check.entryId);
  }
  return out;
}

/**
 * Set `estimateMicros` aside on every total this request moves, and refuse
 * when a budget was already used up before it. A request that starts inside
 * a budget is let through even if it ends past it (the estimate is a worst
 * case, and stopping a request midway helps nobody); the next one is refused.
 */
export async function reserveSpend(
  hackathonId: string,
  userId: string,
  entry: Pick<ModelRuntime, "id" | "source">,
  limits: BudgetLimits,
  estimateMicros: number,
): Promise<{ ok: true; reserved: number } | { ok: false; scope: BudgetScope }> {
  const scopes = scopesFor(fundingForSource(entry.source));
  const estimate = Math.max(0, Math.ceil(estimateMicros));
  await ensureHydrated(hackathonId);
  const keys = scopes.map((s) => scopeKey(s, hackathonId, entry.id, userId));
  let after: number[];
  try {
    after = await Promise.all(keys.map((k) => redis.incrby(k, estimate)));
    keys.forEach((k) => void redis.expire(k, SPEND_TTL).catch(() => 0));
  } catch {
    return { ok: true, reserved: 0 }; // no Redis: unenforced, like plan credits
  }
  for (let i = 0; i < scopes.length; i++) {
    const limit = limits[scopes[i]];
    if (limit != null && Number(after[i]) - estimate >= limit) {
      await Promise.all(keys.map((k) => redis.incrby(k, -estimate).catch(() => 0)));
      return { ok: false, scope: scopes[i] };
    }
  }
  return { ok: true, reserved: estimate };
}

/** Replace a reservation with what the request really cost. */
export async function settleSpend(
  hackathonId: string,
  userId: string,
  entry: Pick<ModelRuntime, "id" | "source">,
  reserved: number,
  actualMicros: number,
): Promise<void> {
  const delta = Math.ceil(actualMicros) - reserved;
  if (delta === 0) return;
  const scopes = scopesFor(fundingForSource(entry.source));
  await Promise.all(
    scopes.map((s) => redis.incrby(scopeKey(s, hackathonId, entry.id, userId), delta).catch(() => 0)),
  );
}

/* --------------------------------- ledger ---------------------------------- */

const BUCKET_SECONDS = 300;

/** Add one metered response to the ledger. */
export async function recordHackathonUsage(input: {
  hackathonId: string;
  userId: string;
  entry: Pick<ModelRuntime, "id" | "label" | "source">;
  usage: Pick<ObservedUsage, "inputTokens" | "outputTokens" | "cachedReadTokens" | "cacheWriteTokens">;
  costMicros: number;
  now?: number;
}): Promise<void> {
  const { hackathonId, userId, entry, usage, costMicros } = input;
  const funding = fundingForSource(entry.source);
  const db = getDb();
  await db
    .insert(hackathonUsage)
    .values({
      hackathonId,
      userId,
      modelId: entry.id,
      modelLabel: entry.label,
      funding,
      requests: 1,
      tokensIn: usage.inputTokens,
      tokensOut: usage.outputTokens,
      cachedTokensRead: usage.cachedReadTokens,
      cachedTokensWrite: usage.cacheWriteTokens,
      costMicros,
    })
    .onConflictDoUpdate({
      target: [hackathonUsage.hackathonId, hackathonUsage.userId, hackathonUsage.modelId, hackathonUsage.funding],
      set: {
        modelLabel: entry.label,
        requests: sql`hackathon_usage.requests + 1`,
        tokensIn: sql`hackathon_usage.tokens_in + excluded.tokens_in`,
        tokensOut: sql`hackathon_usage.tokens_out + excluded.tokens_out`,
        cachedTokensRead: sql`hackathon_usage.cached_tokens_read + excluded.cached_tokens_read`,
        cachedTokensWrite: sql`hackathon_usage.cached_tokens_write + excluded.cached_tokens_write`,
        costMicros: sql`hackathon_usage.cost_micros + excluded.cost_micros`,
        updatedAt: new Date(),
      },
    });
  const bucket = Math.floor((input.now ?? Date.now()) / 1000 / BUCKET_SECONDS) * BUCKET_SECONDS;
  await db
    .insert(hackathonUsageBuckets)
    .values({ hackathonId, bucket, funding, requests: 1, tokens: usage.inputTokens + usage.outputTokens, costMicros })
    .onConflictDoUpdate({
      target: [hackathonUsageBuckets.hackathonId, hackathonUsageBuckets.bucket, hackathonUsageBuckets.funding],
      set: {
        requests: sql`hackathon_usage_buckets.requests + 1`,
        tokens: sql`hackathon_usage_buckets.tokens + excluded.tokens`,
        costMicros: sql`hackathon_usage_buckets.cost_micros + excluded.cost_micros`,
      },
    });
}

export interface UsageTotals {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokensRead: number;
  cachedTokensWrite: number;
  /** List price of everything. */
  costMicros: number;
  /** The part a Claude or ChatGPT plan covered. */
  planMicros: number;
  /** The part that was real money: costMicros − planMicros. */
  billedMicros: number;
}

export const ZERO_USAGE: UsageTotals = {
  requests: 0,
  tokensIn: 0,
  tokensOut: 0,
  cachedTokensRead: 0,
  cachedTokensWrite: 0,
  costMicros: 0,
  planMicros: 0,
  billedMicros: 0,
};

function addRow(into: UsageTotals, row: { funding: string; requests: number; tokensIn: number; tokensOut: number; cachedTokensRead: number; cachedTokensWrite: number; costMicros: number }): UsageTotals {
  const plan = row.funding === "plan" ? row.costMicros : 0;
  return {
    requests: into.requests + row.requests,
    tokensIn: into.tokensIn + row.tokensIn,
    tokensOut: into.tokensOut + row.tokensOut,
    cachedTokensRead: into.cachedTokensRead + row.cachedTokensRead,
    cachedTokensWrite: into.cachedTokensWrite + row.cachedTokensWrite,
    costMicros: into.costMicros + row.costMicros,
    planMicros: into.planMicros + plan,
    billedMicros: into.billedMicros + row.costMicros - plan,
  };
}

export interface UsageReport {
  total: UsageTotals;
  byUser: Record<string, UsageTotals>;
  byModel: Record<string, UsageTotals & { label: string; funding: HackathonFunding }>;
  /** Per contestant and entry, for the detailed table and the export. */
  rows: { userId: string; modelId: string; modelLabel: string; funding: HackathonFunding; totals: UsageTotals }[];
}

/** The hackathon's whole ledger, summed three ways. */
export async function usageReport(hackathonId: string, userId?: string): Promise<UsageReport> {
  const rows = await getDb()
    .select()
    .from(hackathonUsage)
    .where(
      userId
        ? and(eq(hackathonUsage.hackathonId, hackathonId), eq(hackathonUsage.userId, userId))
        : eq(hackathonUsage.hackathonId, hackathonId),
    );
  const report: UsageReport = { total: ZERO_USAGE, byUser: {}, byModel: {}, rows: [] };
  for (const row of rows) {
    const funding: HackathonFunding = row.funding === "plan" ? "plan" : "api";
    report.total = addRow(report.total, row);
    report.byUser[row.userId] = addRow(report.byUser[row.userId] ?? ZERO_USAGE, row);
    const model = report.byModel[row.modelId];
    report.byModel[row.modelId] = { ...addRow(model ?? ZERO_USAGE, row), label: row.modelLabel, funding };
    report.rows.push({ userId: row.userId, modelId: row.modelId, modelLabel: row.modelLabel, funding, totals: addRow(ZERO_USAGE, row) });
  }
  return report;
}

/** Spend per five minutes, oldest first. */
export async function usageBuckets(hackathonId: string): Promise<{ at: number; billedMicros: number; planMicros: number; tokens: number; requests: number }[]> {
  const rows = await getDb()
    .select()
    .from(hackathonUsageBuckets)
    .where(eq(hackathonUsageBuckets.hackathonId, hackathonId));
  const byBucket = new Map<number, { at: number; billedMicros: number; planMicros: number; tokens: number; requests: number }>();
  for (const row of rows) {
    const cur = byBucket.get(row.bucket) ?? { at: row.bucket * 1000, billedMicros: 0, planMicros: 0, tokens: 0, requests: 0 };
    if (row.funding === "plan") cur.planMicros += row.costMicros;
    else cur.billedMicros += row.costMicros;
    cur.tokens += row.tokens;
    cur.requests += row.requests;
    byBucket.set(row.bucket, cur);
  }
  return [...byBucket.values()].sort((a, b) => a.at - b.at);
}
