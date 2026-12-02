/**
 * The LLM proxy's side of hackathon models
 * (/api/internal/llm-proxy/[provider]/[...path]).
 *
 * A hackathon turn's token says only which lineup entry it runs on. Each
 * request looks the entry up again, so the admin's changes land mid-turn:
 * switched off or paused → refused; a different model behind the same agent
 * → the request is rewritten to it; a budget used up → refused in the
 * provider's own error shape. The credential (Botflow's key, the hackathon's
 * plan sign-in, or the endpoint's key) is added here and never reaches the
 * sandbox; usage goes to the hackathon's ledger, never to the user's credits.
 */
import { getFreshAnthropicAccessToken } from "@/lib/anthropic-oauth";
import { chatgptAccountId, getFreshCodexCredentials } from "@/lib/codex-oauth";
import { getUserCredentials } from "@/lib/user-credentials";
import { decryptSecret } from "@/lib/secrets";
import { MODEL_CONFIGS, type EffortLevel, type ModelId } from "@/lib/agent/models";
import { LLM_PROXY_PROVIDERS, type LlmProxyProvider, type UsageDialect } from "@/lib/agent/llm-proxy/providers";
import type { LlmProxyBinding } from "@/lib/agent/llm-proxy/token";
import type { ObservedUsage } from "@/lib/agent/llm-proxy/usage-meter";
import { effectiveStatus } from "./shared";
import { getHackathon, getModel, getParticipant, type HackathonRuntime, type ModelRuntime, type ParticipantRuntime } from "./store";
import {
  BUDGET_MESSAGE,
  budgetLimits,
  recordHackathonUsage,
  requestCostMicros,
  reserveSpend,
  settleSpend,
  type BudgetLimits,
} from "./spend";
import { hackathonPrincipal, proxyProviderForEntry } from "./turn";

export interface HackathonProxyContext {
  hackathon: HackathonRuntime;
  entry: ModelRuntime;
  participant: ParticipantRuntime;
  limits: BudgetLimits;
}

type Refusal = { ok: false; status: number; message: string };

/** Load and check the entry behind a hackathon token for this request. */
export async function loadHackathonProxyContext(
  binding: LlmProxyBinding,
  provider: LlmProxyProvider,
): Promise<{ ok: true; ctx: HackathonProxyContext } | Refusal> {
  const ref = binding.hackathon;
  if (!ref) return { ok: false, status: 401, message: "Invalid or expired Botflow proxy token" };
  const hackathon = await getHackathon(ref.hackathonId);
  const status = hackathon ? effectiveStatus(hackathon) : null;
  if (!hackathon || (status !== "live" && status !== "paused")) {
    return { ok: false, status: 403, message: "The hackathon is over, so its models have stopped. Pick one of your own models to keep going." };
  }
  if (status === "paused") {
    return { ok: false, status: 403, message: "The hackathon is paused. The agent will be back when the clock restarts; send your message again then." };
  }
  const [entry, participant] = await Promise.all([
    getModel(ref.hackathonId, ref.modelId),
    getParticipant(ref.hackathonId, binding.userId),
  ]);
  if (!participant || participant.status !== "active") {
    return { ok: false, status: 403, message: "You're no longer in this hackathon, so its models have stopped." };
  }
  if (!entry || !entry.enabled) {
    return { ok: false, status: 403, message: "The organizer switched this model off. Pick another model and send your message again." };
  }
  // Swapped to something this turn's agent can't talk to: the turn ends, the next one starts on the new agent.
  if (entry.harness !== ref.harness || proxyProviderForEntry(entry) !== provider) {
    return { ok: false, status: 409, message: `The organizer changed how ${entry.label} is served. Send your message again to continue on the new setup.` };
  }
  return { ok: true, ctx: { hackathon, entry, participant, limits: budgetLimits(hackathon, entry, participant) } };
}

/** OpenAI has no "max"; its top level is xhigh. */
function openAiEffort(effort: EffortLevel): string {
  return effort === "max" ? "xhigh" : effort;
}

/**
 * Body rewrites for a hackathon request (hooks for rewriteRequestBody).
 * `before` settles which model is asked for; `after` pins the entry's effort.
 */
export function hackathonBodyHooks(
  ctx: HackathonProxyContext,
  binding: LlmProxyBinding,
  dialect: UsageDialect,
  subpath: string,
): { before: (body: Record<string, unknown>) => string | void; after: (body: Record<string, unknown>) => void } {
  const { entry } = ctx;
  return {
    before(body) {
      if (dialect === "google") return; // the model is in the URL; the route checks it
      const requested = typeof body.model === "string" ? body.model : null;
      if (requested === entry.apiModelId) return;
      // The model this turn was started on: the entry has been swapped since.
      if (requested && binding.modelAllowlist.includes(requested)) {
        body.model = entry.apiModelId;
        return;
      }
      // An endpoint serves the one model the admin named, whatever the agent
      // calls its helpers.
      if (entry.source === "endpoint") {
        body.model = entry.apiModelId;
        return;
      }
      // Claude Code also runs small background requests on other Claude models.
      if (entry.harness === "claude-code") return;
      return `Model ${requested ?? "(missing)"} is not permitted for this turn`;
    },
    after(body) {
      if (!entry.effort || body.model !== entry.apiModelId) return;
      if (dialect === "anthropic") {
        if (!subpath.endsWith("v1/messages")) return;
        const outputConfig = (body.output_config ?? {}) as Record<string, unknown>;
        body.output_config = { ...outputConfig, effort: entry.effort };
      } else if (dialect === "openai-responses") {
        const reasoning = (body.reasoning ?? {}) as Record<string, unknown>;
        body.reasoning = { ...reasoning, effort: openAiEffort(entry.effort) };
      } else if (dialect === "openai-chat") {
        body.reasoning_effort = openAiEffort(entry.effort);
      }
    },
  };
}

const RESERVE_OUTPUT_TOKENS = Number(process.env.LLM_PROXY_RESERVE_OUTPUT_TOKENS) || 8_192;

/** Worst-case list price of a request about to be forwarded (see billing.ts estimateRequestCredits). */
export function estimateRequestMicros(entry: ModelRuntime, bodyBytes: number, effectiveMaxOutput: number): number {
  return requestCostMicros(entry, {
    inputTokens: Math.min(Math.ceil(bodyBytes / 4), entry.contextTokens),
    outputTokens: Math.min(effectiveMaxOutput, RESERVE_OUTPUT_TOKENS),
    cachedReadTokens: 0,
    cacheWriteTokens: 0,
  });
}

/** Budget gate for one request. */
export async function reserveHackathonRequest(
  ctx: HackathonProxyContext,
  userId: string,
  estimateMicros: number,
): Promise<{ ok: true; reserved: number } | { ok: false; message: string }> {
  const res = await reserveSpend(ctx.hackathon.id, userId, ctx.entry, ctx.limits, estimateMicros);
  return res.ok ? res : { ok: false, message: BUDGET_MESSAGE[res.scope](ctx.entry.label) };
}

const BOTFLOW_MODEL_BY_API_ID = new Map<string, ModelId>(
  Object.values(MODEL_CONFIGS).map((c) => [c.apiModelId, c.id]),
);

/** Exactly-once settlement for one hackathon request: totals, then the ledger. */
export function createHackathonSettlement(ctx: HackathonProxyContext, userId: string, reserved: number) {
  let settled = false;
  return async function settle(usage: ObservedUsage | null, observedProviderModel: string | null): Promise<void> {
    if (settled) return;
    settled = true;
    const { hackathon, entry } = ctx;
    const hasUsage = Boolean(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
    // A Botflow model other than the entry's (Claude Code's background
    // requests) is priced as itself; anything unknown as the entry.
    const observed =
      entry.source !== "endpoint" && observedProviderModel && observedProviderModel !== entry.apiModelId
        ? (BOTFLOW_MODEL_BY_API_ID.get(observedProviderModel) ?? null)
        : null;
    const cost = hasUsage ? requestCostMicros(entry, usage!, observed) : 0;
    await settleSpend(hackathon.id, userId, entry, reserved, cost).catch(() => {});
    if (hasUsage) {
      await recordHackathonUsage({ hackathonId: hackathon.id, userId, entry, usage: usage!, costMicros: cost }).catch((err) =>
        console.error("[hackathon] failed to record usage:", err),
      );
    }
  };
}

export interface HackathonUpstream {
  /** Where the request really goes. */
  url: string;
  /** When set, send it to the admin's computer instead, which forwards it to `url`. */
  relay: { url: string; secret: string } | null;
}

/**
 * Add the entry's credential to `headers` and say where the request goes.
 * `headers` already holds the sandbox's headers minus anything credential-like.
 */
export async function prepareHackathonUpstream(
  ctx: HackathonProxyContext,
  provider: LlmProxyProvider,
  subpath: string,
  search: string,
  dialect: UsageDialect,
  userId: string,
  headers: Headers,
): Promise<({ ok: true } & HackathonUpstream) | Refusal> {
  const { hackathon, entry } = ctx;
  const spec = LLM_PROXY_PROVIDERS[provider];
  const unavailable: Refusal = {
    ok: false,
    status: 401,
    message: `${entry.label} isn't available right now. Pick another model, or tell the hackathon's organizer.`,
  };
  let url: string;

  if (entry.source === "endpoint") {
    if (!entry.endpointBaseUrl) return unavailable;
    url = `${entry.endpointBaseUrl.replace(/\/+$/, "")}/${subpath}${search}`;
    const key = decryptSecret(entry.endpointApiKeyEnc);
    if (key) {
      headers.set("authorization", `Bearer ${key}`);
      // Anthropic-style servers read the key from either header.
      if (dialect === "anthropic") headers.set("x-api-key", key);
    }
  } else {
    url = `${spec.upstreamBase}/${subpath}${search}`;
    if (entry.source === "platform") {
      const key = spec.platformKeyEnv ? process.env[spec.platformKeyEnv] : undefined;
      if (!key) return unavailable;
      if (spec.authStyle === "bearer") headers.set("authorization", `Bearer ${key}`);
      else headers.set(spec.authStyle, key);
      if (spec.extraPlatformHeaders) {
        for (const [k, v] of Object.entries(spec.extraPlatformHeaders({ userId }))) headers.set(k, v);
      }
    } else {
      // The hackathon's own plan sign-in, refreshed here like a user's.
      const principal = hackathonPrincipal(hackathon.id);
      const creds = await getUserCredentials(principal);
      if (entry.source === "claude-plan") {
        const token = await getFreshAnthropicAccessToken(
          {
            claudeOAuthAccessToken: creds.claudeOAuthAccessToken,
            claudeOAuthRefreshToken: creds.claudeOAuthRefreshToken,
            claudeOAuthExpiresAt: creds.claudeOAuthExpiresAt,
          },
          principal,
        );
        if (!token) return unavailable;
        headers.set("authorization", `Bearer ${token}`);
      } else {
        const fresh = await getFreshCodexCredentials(
          {
            codexOAuthAccessToken: creds.codexOAuthAccessToken,
            codexOAuthRefreshToken: creds.codexOAuthRefreshToken,
            codexOAuthExpiresAt: creds.codexOAuthExpiresAt,
          },
          principal,
        );
        if (!fresh) return unavailable;
        headers.set("authorization", `Bearer ${fresh.accessToken}`);
        const accountId = chatgptAccountId(fresh.accessToken) ?? creds.codexOAuthAccountId;
        if (accountId) headers.set("chatgpt-account-id", accountId);
      }
    }
  }

  let relay: HackathonUpstream["relay"] = null;
  if (entry.viaRelay) {
    const secret = decryptSecret(hackathon.relaySecretEnc);
    if (!hackathon.relayUrl || !secret) return unavailable;
    relay = { url: hackathon.relayUrl.replace(/\/+$/, ""), secret };
  }
  return { ok: true, url, relay };
}

/** Headers the companion on the admin's computer reads (and strips) before forwarding. */
export const RELAY_TARGET_HEADER = "x-botflow-relay-target";
export const RELAY_SECRET_HEADER = "x-botflow-relay-secret";

/** Send a request to `upstream`, through the admin's computer when the entry says so. */
export function fetchHackathonUpstream(
  upstream: HackathonUpstream,
  init: { method: string; headers: Headers; body?: string; signal?: AbortSignal },
): Promise<Response> {
  if (!upstream.relay) {
    return fetch(upstream.url, { ...init, redirect: "manual" });
  }
  const headers = new Headers(init.headers);
  headers.set(RELAY_TARGET_HEADER, upstream.url);
  headers.set(RELAY_SECRET_HEADER, upstream.relay.secret);
  return fetch(`${upstream.relay.url}/relay`, { ...init, headers, redirect: "manual" });
}
