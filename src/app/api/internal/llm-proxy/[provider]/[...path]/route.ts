/**
 * Universal streaming LLM proxy — every in-sandbox agent's provider traffic
 * transits here (generalization of the Phase-0 anthropic spike; see
 * docs/features/llm-proxy.md).
 *
 * The sandbox holds only a short-lived `bfap_…` token (minted per turn,
 * Redis-bound, sliding TTL). This route:
 *   auth     — token from Authorization / x-api-key / x-goog-api-key →
 *              binding; unknown/revoked → 401. No Clerk session; the token
 *              IS the auth. The binding also names the ONE provider the
 *              token may call.
 *   authz    — binding names user + project + credential mode + model
 *              allowlist. Nothing from the request body influences whose
 *              credential is used.
 *   rewrite  — body parsed once: platform mode enforces the model allowlist
 *              and inserts/clamps the output cap; openai-chat streams get
 *              stream_options.include_usage injected (no usage frame, no
 *              billing).
 *   billing  — platform mode reserves worst-case weekly credits per request
 *              BEFORE forwarding (402 in the provider's error dialect when
 *              exhausted) and settles to metered usage after. Personal modes
 *              record usage with credits=0.
 *   inject   — platform env key / user BYOK key / fresh OAuth access token
 *              (anthropic; refresh happens server-side mid-turn). Real
 *              credentials never leave this process.
 *   hackathon — a hackathon model's token names a lineup entry instead of a
 *              credential mode: the entry is looked up on every request
 *              (src/lib/hackathon/proxy.ts), which decides the model, the
 *              credential, the upstream and the budget, and takes the usage.
 *   forward  — streaming passthrough; the response is tee'd — the client
 *              branch is returned untouched, the meter branch feeds the
 *              usage parser (+ clock heuristic for passively-caching
 *              providers that don't report).
 */
import { NextRequest } from "next/server";
import { fetchWithUpstreamRetry } from "@/lib/agent/llm-proxy/upstream-retry";
import {
  LLM_PROXY_PROVIDERS,
  isLlmProxyProvider,
  type LlmProxyProvider,
} from "@/lib/agent/llm-proxy/providers";
import {
  resolveLlmProxyToken,
  touchLlmProxyToken,
} from "@/lib/agent/llm-proxy/token";
import {
  rewriteRequestBody,
  createUsageParser,
  meterResponse,
  applyClockHeuristic,
  clockHeuristicKey,
  PLATFORM_MAX_OUTPUT_TOKENS,
} from "@/lib/agent/llm-proxy/usage-meter";
import {
  reserveForRequest,
  createSettlement,
  creditsExhaustedResponse,
  dialectErrorResponse,
} from "@/lib/agent/llm-proxy/billing";
import { getFreshAnthropicAccessToken } from "@/lib/anthropic-oauth";
import { chatgptAccountId, getFreshCodexCredentials } from "@/lib/codex-oauth";
import { getUserCredentials } from "@/lib/user-credentials";
import { getUserTier } from "@/lib/tier";
import { enforce, identifierFor } from "@/lib/rate-limit";
import { hackathonErrorText } from "@/lib/agent/failures";
import {
  createHackathonSettlement,
  estimateRequestMicros,
  fetchHackathonUpstream,
  hackathonBodyHooks,
  loadHackathonProxyContext,
  prepareHackathonUpstream,
  reserveHackathonRequest,
  type HackathonProxyContext,
  type HackathonUpstream,
} from "@/lib/hackathon/proxy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/** Hop-by-hop / platform / credential headers never forwarded upstream. */
const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "accept-encoding",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
  "cookie",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "x-vercel-protection-bypass",
]);

/** Response headers dropped so streaming re-encoding stays consistent
 *  (undici already decompressed the body; the header would lie). */
const STRIP_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
]);

const GOOGLE_MODEL_RE = /^(?:v1beta|v1)\/models\/([^/:]+):/;

async function proxy(
  req: NextRequest,
  { params }: { params: Promise<{ provider: string; path: string[] }> },
) {
  const started = Date.now();
  const { provider: providerParam, path } = await params;

  if (!isLlmProxyProvider(providerParam)) {
    return new Response(JSON.stringify({ error: "Unknown provider" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }
  const provider: LlmProxyProvider = providerParam;
  const spec = LLM_PROXY_PROVIDERS[provider];
  const subpath = (path ?? []).join("/");

  // A custom endpoint answers in whichever dialect its agent speaks, so
  // errors are shaped by the path's dialect there, not by the provider name.
  const dialect = spec.dialectForPath(subpath);
  const errorAs: LlmProxyProvider =
    provider === "custom" ? (dialect === "anthropic" ? "anthropic" : "openai") : provider;

  if (!spec.pathAllowlist.test(subpath)) {
    return dialectErrorResponse(errorAs, 404, "Unknown proxy path", "not_found");
  }

  // Token may arrive under any of the three auth vocabularies depending on
  // which client library the sandbox agent used.
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim();
  const candidate =
    bearer ||
    req.headers.get("x-api-key")?.trim() ||
    req.headers.get("x-goog-api-key")?.trim() ||
    "";
  const binding = await resolveLlmProxyToken(candidate);
  if (!binding) {
    return dialectErrorResponse(errorAs, 401, "Invalid or expired Botflow proxy token", "invalid_api_key");
  }
  if (binding.provider !== provider) {
    return dialectErrorResponse(errorAs, 401, "Proxy token not valid for this provider", "invalid_api_key");
  }
  // Only a hackathon model's token may reach an admin-named endpoint.
  if (provider === "custom" && binding.credMode !== "hackathon") {
    return dialectErrorResponse(errorAs, 401, "Proxy token not valid for this provider", "invalid_api_key");
  }
  touchLlmProxyToken(candidate).catch(() => {});

  // /api/internal/* bypasses the edge limiter (shared sandbox egress IPs) —
  // per-tenant enforcement happens here, keyed by the binding's user. Bounds
  // what a stolen in-turn token can do.
  const blocked = await enforce(identifierFor(binding.userId, req), "llmProxy");
  if (blocked) return blocked;

  const isPlatform = binding.credMode === "platform";
  const hasBody = req.method !== "GET" && req.method !== "HEAD";

  // A hackathon model: the lineup entry as it is right now decides everything
  // below (it may have been swapped, switched off or paused since the turn began).
  let hackathon: HackathonProxyContext | null = null;
  if (binding.credMode === "hackathon") {
    const loaded = await loadHackathonProxyContext(binding, provider);
    if (!loaded.ok) {
      return dialectErrorResponse(errorAs, loaded.status, hackathonErrorText(loaded.message), "invalid_request_error");
    }
    hackathon = loaded.ctx;
  }

  // ── Body rewrite + billing pre-flight ────────────────────────────────────
  let outboundBody: string | null = null;
  let observedModel: string | null = null;
  let reserved = 0;
  let hackathonReserved = 0;

  if (hasBody) {
    const raw = await req.text();
    // Codex only ever uses the turn's model (compaction included), so its
    // allowlist is enforced too: a copied token can't pick other models.
    // A hackathon entry settles the model itself (its hooks), and its
    // Botflow-key requests are capped like any platform request.
    const enforceAllowlist = !hackathon && (isPlatform || provider === "codex");
    const rewritten = rewriteRequestBody(raw, {
      dialect,
      enforceModelAllowlist: enforceAllowlist ? binding.modelAllowlist : null,
      capOutputTokens: isPlatform || hackathon?.entry.source === "platform" ? PLATFORM_MAX_OUTPUT_TOKENS : null,
      anthropicMessagesCall: provider === "anthropic" && subpath === "v1/messages",
      ...(hackathon ? hackathonBodyHooks(hackathon, binding, dialect, subpath) : {}),
    });
    if ("rejected" in rewritten) {
      return dialectErrorResponse(errorAs, 403, rewritten.rejected, "invalid_request_error");
    }
    outboundBody = rewritten.body;
    observedModel = rewritten.model;

    // google carries the model in the URL — extract for allowlist + billing.
    if (dialect === "google") {
      const urlModel = GOOGLE_MODEL_RE.exec(subpath)?.[1] ?? null;
      observedModel = urlModel;
      const urlAllowlist = hackathon ? [hackathon.entry.apiModelId] : isPlatform ? binding.modelAllowlist : null;
      if (urlAllowlist && urlModel && !urlAllowlist.includes(urlModel)) {
        return dialectErrorResponse(
          provider, 403, `Model ${urlModel} is not permitted for this turn`, "invalid_request_error",
        );
      }
    } else if (!hackathon && !enforceAllowlist && observedModel && !binding.modelAllowlist.includes(observedModel)) {
      // Advisory only on personal creds — CC runs background models there.
      console.log(JSON.stringify({
        tag: "llm-proxy", event: "model_off_allowlist_advisory",
        provider, credMode: binding.credMode, model: observedModel, turnId: binding.turnId,
      }));
    }

    if (isPlatform) {
      const tier = await getUserTier(binding.userId);
      const reservation = await reserveForRequest(binding, tier, {
        bodyBytes: raw.length,
        effectiveMaxOutput: rewritten.effectiveMaxOutput,
      });
      if (!reservation.ok) {
        return creditsExhaustedResponse(provider, reservation.reason);
      }
      reserved = reservation.reserved;
    }

    if (hackathon) {
      const reservation = await reserveHackathonRequest(
        hackathon,
        binding.userId,
        estimateRequestMicros(hackathon.entry, raw.length, rewritten.effectiveMaxOutput),
      );
      if (!reservation.ok) {
        return dialectErrorResponse(errorAs, 402, hackathonErrorText(reservation.message), "insufficient_quota");
      }
      hackathonReserved = reservation.reserved;
    }
  }

  const settle = hackathon
    ? createHackathonSettlement(hackathon, binding.userId, hackathonReserved)
    : createSettlement(binding, reserved);

  // ── Credential injection ──────────────────────────────────────────────────
  const headers = new Headers();
  req.headers.forEach((value, key) => {
    if (STRIP_REQUEST_HEADERS.has(key.toLowerCase())) return;
    if (key.toLowerCase().startsWith("x-vercel-")) return;
    headers.set(key, value);
  });
  if (outboundBody !== null) headers.set("content-type", "application/json");

  let hackathonUpstream: HackathonUpstream | null = null;
  if (hackathon) {
    const prepared = await prepareHackathonUpstream(
      hackathon, provider, subpath, req.nextUrl.search, dialect, binding.userId, headers,
    );
    if (!prepared.ok) {
      await settle(null, observedModel);
      return dialectErrorResponse(errorAs, prepared.status, hackathonErrorText(prepared.message), "invalid_api_key");
    }
    hackathonUpstream = prepared;
  } else if (binding.credMode === "oauth" && provider === "codex") {
    // The user's ChatGPT plan, refreshed server-side (a long turn survives an
    // expiry without the sandbox noticing). The ChatGPT backend also needs
    // the account the plan belongs to.
    const creds = await getUserCredentials(binding.userId);
    const fresh = await getFreshCodexCredentials(
      {
        codexOAuthAccessToken: creds.codexOAuthAccessToken,
        codexOAuthRefreshToken: creds.codexOAuthRefreshToken,
        codexOAuthExpiresAt: creds.codexOAuthExpiresAt,
      },
      binding.userId,
    );
    if (!fresh) {
      await settle(null, observedModel);
      return dialectErrorResponse(provider, 401, "Your ChatGPT sign-in has expired. Reconnect ChatGPT in Settings.", "invalid_api_key");
    }
    headers.set("authorization", `Bearer ${fresh.accessToken}`);
    // The account the token we send belongs to (a stored id could be stale).
    const accountId = chatgptAccountId(fresh.accessToken) ?? creds.codexOAuthAccountId;
    if (accountId) headers.set("chatgpt-account-id", accountId);
  } else if (binding.credMode === "oauth") {
    // anthropic (the mint path guarantees it); refresh server-side so a
    // long turn survives an OAuth expiry without the sandbox noticing.
    const creds = await getUserCredentials(binding.userId);
    const token = await getFreshAnthropicAccessToken(
      {
        claudeOAuthAccessToken: creds.claudeOAuthAccessToken,
        claudeOAuthRefreshToken: creds.claudeOAuthRefreshToken,
        claudeOAuthExpiresAt: creds.claudeOAuthExpiresAt,
      },
      binding.userId,
    );
    if (!token) {
      await settle(null, observedModel);
      return dialectErrorResponse(provider, 401, "OAuth credentials unavailable for this turn", "invalid_api_key");
    }
    headers.set("authorization", `Bearer ${token}`);
  } else if (binding.credMode === "byok") {
    const creds = await getUserCredentials(binding.userId);
    const key = spec.byokCredField ? creds[spec.byokCredField] : null;
    if (!key) {
      await settle(null, observedModel);
      return dialectErrorResponse(provider, 401, "API key unavailable for this turn", "invalid_api_key");
    }
    setUpstreamAuth(headers, spec.authStyle, key);
  } else {
    const key = spec.platformKeyEnv ? process.env[spec.platformKeyEnv] : undefined;
    if (!key) {
      await settle(null, observedModel);
      return dialectErrorResponse(provider, 401, "Platform credentials unavailable", "invalid_api_key");
    }
    setUpstreamAuth(headers, spec.authStyle, key);
    if (spec.extraPlatformHeaders) {
      for (const [k, v] of Object.entries(spec.extraPlatformHeaders({ userId: binding.userId }))) {
        headers.set(k, v);
      }
    }
  }

  // ── Forward ───────────────────────────────────────────────────────────────
  const url = `${spec.upstreamBase}/${subpath}${req.nextUrl.search}`;
  let upstream: Response;
  try {
    // Transient gateway failures (502/503/504, connection errors) get two
    // quick retries before reaching the agent — see upstream-retry.ts.
    upstream = await fetchWithUpstreamRetry(
      () =>
        hackathonUpstream
          ? fetchHackathonUpstream(hackathonUpstream, {
              method: req.method,
              headers,
              ...(outboundBody !== null ? { body: outboundBody } : {}),
            })
          : fetch(url, {
              method: req.method,
              headers,
              ...(outboundBody !== null ? { body: outboundBody } : {}),
              redirect: "manual",
            }),
      {
        onRetry: ({ attempt, status, delayMs }) =>
          console.warn(
            JSON.stringify({ tag: "llm-proxy-retry", provider, path: subpath, attempt: attempt + 1, status, delayMs }),
          ),
      },
    );
  } catch (err) {
    console.error("[llm-proxy] upstream fetch failed:", err);
    await settle(null, observedModel);
    return dialectErrorResponse(
      errorAs,
      502,
      hackathonUpstream?.relay ? "The hackathon's relay computer couldn't be reached" : "Upstream request failed",
      "api_error",
    );
  }

  const respHeaders = new Headers();
  upstream.headers.forEach((value, key) => {
    if (STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    respHeaders.set(key, value);
  });
  const ttfbMs = Date.now() - started;
  respHeaders.set("server-timing", `bf_proxy;dur=${ttfbMs}`);

  console.log(JSON.stringify({
    tag: "llm-proxy",
    provider,
    path: subpath,
    method: req.method,
    credMode: binding.credMode,
    ...(hackathon ? { hackathonId: hackathon.hackathon.id, hackathonModel: hackathon.entry.id, relay: Boolean(hackathonUpstream?.relay) } : {}),
    projectId: binding.projectId,
    turnId: binding.turnId,
    status: upstream.status,
    reserved,
    ttfbMs,
  }));

  // Error responses carry no usage — release the reservation, pass through.
  if (!upstream.ok || !upstream.body) {
    await settle(null, observedModel);
    return new Response(upstream.body, { status: upstream.status, headers: respHeaders });
  }

  // ── Meter the 2xx stream (client branch returns untouched) ───────────────
  const responseIsStream = (upstream.headers.get("content-type") ?? "")
    .includes("text/event-stream");
  const parser = createUsageParser(dialect, responseIsStream);
  const clientBranch = meterResponse(upstream.body, parser, (usage) => {
    void (async () => {
      let finalUsage = usage;
      if (spec.clockHeuristic) {
        finalUsage = await applyClockHeuristic(
          usage,
          clockHeuristicKey({
            provider,
            credMode: binding.credMode,
            userId: binding.userId,
            projectId: binding.projectId,
          }),
          started,
        );
      }
      if (binding.credMode === "platform" && (!finalUsage.complete || finalUsage.inputTokens === 0)) {
        // Billable stream that ended without a terminal usage frame — settle
        // what we saw, but make it loud: silent undercount is a revenue leak.
        console.log(JSON.stringify({
          tag: "llm-proxy", event: "incomplete_usage", provider,
          projectId: binding.projectId, turnId: binding.turnId, usage: finalUsage,
        }));
      }
      await settle(finalUsage, observedModel);
    })();
  });

  return new Response(clientBranch, { status: upstream.status, headers: respHeaders });
}

function setUpstreamAuth(headers: Headers, style: "bearer" | "x-api-key" | "x-goog-api-key", key: string) {
  if (style === "bearer") headers.set("authorization", `Bearer ${key}`);
  else if (style === "x-api-key") headers.set("x-api-key", key);
  else headers.set("x-goog-api-key", key);
}

export { proxy as GET, proxy as POST };
