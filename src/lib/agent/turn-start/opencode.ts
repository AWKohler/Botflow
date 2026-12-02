/**
 * OpenCode turn starter — runs every model that neither Claude Code nor
 * Codex does. Drives an `opencode` subprocess inside the project's sandbox.
 * All provider traffic goes through the LLM proxy (the sandbox holds a
 * turn-scoped token; BYOK keys and platform server keys never enter it).
 * Personal-credential Anthropic traffic is refused (it derives to Claude
 * Code per Anthropic's ToS); ChatGPT-plan turns are handed to Codex.
 *
 * Used by /api/agent/opencode (which streams the turn) and the thread queue
 * drain. A deliberate near-clone of the Claude Code starter — both share the
 * turn-input helpers, host-tool selection, and tool-token minting so their
 * contracts can't drift.
 */
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import {
  getUserCredentials,
} from "@/lib/user-credentials";
import {
  getOrCreatePersistentSandbox,
} from "@/lib/vercel-sandbox";
import {
  MODEL_CONFIGS,
  PROVIDER_DISPLAY_NAME,
} from "@/lib/agent/models";
import {
  getUserTier,
} from "@/lib/tier";
import {
  getMonthlyCreditsKV,
  getMonthlyLimit,
  getWeeklyCredits,
  getWeeklyLimit,
} from "@/lib/credits";
import {
  limitReachedResponse,
} from "@/lib/plan-response";
import {
  recordTokenUsage,
} from "@/lib/usage";

import {
  REVENUECAT_ENABLED,
  STRIPE_CONNECT_ENABLED,
} from "@/lib/feature-flags";
import {
  OAUTH_PROVIDER_IDS,
} from "@/lib/oauth-providers/registry";
import {
  deriveAgentBackend,
} from "@/lib/agent/derive-backend";
import {
  credFlagsFromUserCredentials,
} from "@/lib/agent/backend-resolution";
import {
  resolveOpenCodeModel,
  openCodeCredModeForModel,
} from "@/lib/agent/opencode/models";
import {
  mintLlmProxyToken,
  revokeLlmProxyToken,
  llmProxyOrigin,
} from "@/lib/agent/llm-proxy/token";
import {
  LLM_PROXY_PROVIDERS,
  proxyProviderForOpenCodeId,
} from "@/lib/agent/llm-proxy/providers";
import {
  ensureOpenCodeInstalled,
  writeOpenCodeAuth,
  writeOpenCodeScripts,
  writeOpenCodeAppendPrompt,
  resolveOpenCodePaths,
} from "@/lib/agent/opencode/setup";
import {
  buildOpenCodeAppendPrompt,
} from "@/lib/agent/opencode/system-prompt";
import {
  getOpenCodeSessionId,
  setOpenCodeSessionId,
} from "@/lib/agent/opencode/session-store";
import {
  createOpenCodeTranslator,
  type OpenCodeBridgeEvent,
} from "@/lib/agent/opencode/translator";
import {
  mintToolToken,
  revokeToolToken,
} from "@/lib/agent/claude-code/tool-token";
import {
  buildPrepareTurnScript,
  parseCapacityRefusal,
  parseThreadBusy,
  threadAbortFile,
  threadPidFile,
  threadSteerDir,
  turnEventFile,
} from "@/lib/agent/claude-code/bridge-control";
import {
  getTurnRecord,
  setTurnRecord,
  markTurnEnded,
  markTurnDead,
} from "@/lib/agent/claude-code/turn-registry";
import {
  selectHostTools,
} from "@/lib/agent/host-tools/definitions";
import {
  awarenessNote,
  ensureThreadSegment,
  noteTurnStarted,
  otherRunningThreadTitles,
  setTitleIfEmpty,
  threadModel,
} from "@/lib/agent/threads";
import {
  assistantMessageIdForTurn,
  saveUserMessage,
} from "@/lib/agent/turn-persistence";
import {
  agentUnavailableResponse,
  capacityResponse,
  jsonError,
  threadBusyResponse,
  extractCurrentUserText,
  extractCurrentUserMessageId,
  extractCurrentUserImageParts,
  fetchPromptImages,
  buildPriorConversationPreamble,
} from "@/lib/agent/turn-input";
import { clearStartupPhase, noteStartupPhase } from "@/lib/agent/startup-phase";
import type { TurnStartContext, TurnStartResult } from "./types";
import { acquireThreadSpawnLock, releaseThreadSpawnLock } from "./spawn-lock";
import { startCodexTurn } from "./codex";
import { wantsProgressBeacon } from "@/lib/native/agent-push";
import { proxyProviderForEntry, sandboxProxyBase } from "@/lib/hackathon/turn";
import type { ModelRuntime } from "@/lib/hackathon/store";
import type { OpenCodeModelRef } from "@/lib/agent/opencode/models";

/** OpenCode's provider id for a hackathon's custom endpoint (declared per turn, with the openai-compatible adapter). */
const HACKATHON_OPENCODE_PROVIDER = "hackathon";

/** A hackathon lineup entry as OpenCode's { providerID, modelID }. */
function hackathonOpenCodeModel(entry: ModelRuntime): OpenCodeModelRef {
  if (entry.source === "platform" && entry.baseModelId) return resolveOpenCodeModel(entry.baseModelId);
  return {
    providerID: HACKATHON_OPENCODE_PROVIDER,
    modelID: entry.apiModelId,
    // Nothing in OpenCode's catalog knows this model: say what it can do.
    declaration: {
      name: entry.label,
      attachment: entry.supportsImages,
      tool_call: true,
      temperature: true,
      modalities: { input: entry.supportsImages ? ["text", "image"] : ["text"], output: ["text"] },
      limit: { context: entry.contextTokens, output: Math.min(32_000, Math.max(4_096, Math.floor(entry.contextTokens / 4))) },
    },
  };
}

/**
 * Start one turn on this agent in a thread: derive and check credentials,
 * prepare the sandbox, admit against capacity, spawn the detached bridge and
 * register the turn. Called by the agent route (which streams the result) and
 * by the thread queue drain (which doesn't). Never throws for expected
 * refusals — they come back as `{ ok: false, response }`.
 */
export async function startOpenCodeTurn(ctx: TurnStartContext): Promise<TurnStartResult> {
  const { userId, platform, project, thread } = ctx;

  const selectedModel = threadModel(thread, project);
  // A hackathon model (startAgentTurn decided): the lineup entry names the
  // model and pays; the user's own credentials, tier and credits play no part.
  const hk = ctx.hackathon ?? null;
  if (hk) return startOpenCodeTurnWith(ctx, hackathonOpenCodeModel(hk.entry));

  const creds = await getUserCredentials(userId);
  const credFlags = credFlagsFromUserCredentials(creds);
  const userTier = await getUserTier(userId);
  // Single source of truth: re-derive the backend server-side so the routing
  // decision is tamper-proof. With the LLM proxy, this is also what keeps
  // personal-credential Anthropic traffic OFF OpenCode (it derives to
  // claude-code) and enforces the platform-mode tier gate.
  const derived = deriveAgentBackend({
    model: selectedModel,
    platform,
    creds: credFlags,
    tier: userTier,
  });
  // ChatGPT-plan turns run on Codex now; a client still on older code posts
  // them here.
  if (derived.backend === "codex") return startCodexTurn(ctx);
  if (derived.backend !== "opencode") {
    return { ok: false, response: agentUnavailableResponse("backend_mismatch") };
  }
  if (!derived.runnable) {
    return { ok: false, response: agentUnavailableResponse(derived.reason) };
  }
  return startOpenCodeTurnWith(ctx, resolveOpenCodeModel(selectedModel), { credFlags, userTier });
}

/** The rest of an OpenCode turn, once the model and who pays are settled. */
async function startOpenCodeTurnWith(
  ctx: TurnStartContext,
  modelRef: OpenCodeModelRef,
  /** The user's own credentials and tier; absent for a hackathon model. */
  personal?: { credFlags: ReturnType<typeof credFlagsFromUserCredentials>; userTier: Awaited<ReturnType<typeof getUserTier>> },
): Promise<TurnStartResult> {
  const { userId, projectId, platform, messages, project, thread, origin } = ctx;
  const threadId = thread.id;
  const selectedModel = threadModel(thread, project);
  const hk = ctx.hackathon ?? null;

  const userPrompt = extractCurrentUserText(messages);
  // Resolve attached images server-side (self-contained payload; the sandbox
  // may not reach the upload CDN) — skipped entirely for text-only models.
  const supportsImages = hk ? hk.entry.supportsImages : MODEL_CONFIGS[selectedModel].supportsImages;
  const imageParts = supportsImages ? extractCurrentUserImageParts(messages) : [];
  const images = imageParts.length ? await fetchPromptImages(imageParts) : [];
  if (!userPrompt && images.length === 0) {
    return { ok: false, response: jsonError(400, "No user text or image in last message") };
  }

  // Prior-conversation preamble — keeps continuity when there's no resumable
  // session (fresh sandbox, backend switch). Same format as the CC route.
  const preamble = buildPriorConversationPreamble(messages);
  const prompt = preamble
    ? `[Prior conversation context — earlier turns from this session. The project filesystem reflects everything that happened.]\n\n${preamble}\n\n[End of context. The user's current message:]\n\n${userPrompt}`
    : userPrompt;

  // ── Credential mode ───────────────────────────────────────────────────────
  // byok/platform: the sandbox gets a bfap_ LLM-proxy token; the real key
  //   (the user's or the platform's) is injected server-side at
  //   /api/internal/llm-proxy/<provider>, which also meters + bills
  //   platform-mode requests. (ChatGPT-plan turns never reach here: they
  //   derive to Codex.)
  const turnId = Math.random().toString(36).slice(2, 10);
  const credMode = personal
    ? openCodeCredModeForModel(selectedModel, { ...personal.credFlags, hasCodexOAuth: false })
    : null;

  const proxyProvider = hk ? proxyProviderForEntry(hk.entry) : proxyProviderForOpenCodeId(modelRef.providerID);
  if (!proxyProvider) {
    return { ok: false, response: agentUnavailableResponse("no_provider_credentials") }; // unmappable — cannot happen for registry models
  }
  if (personal && credMode === null) {
    const userTier = personal.userTier;
    // Platform mode pre-flight — a cheap KV-only early exit at turn start
    // (never Neon on this hot path). The binding per-request gate is the
    // atomic spillover reservation at the proxy (reservePlatformCredits):
    // weekly paces, boundary-straddling requests spill into monthly
    // headroom, monthly is the hard ceiling. The tier gate already ran
    // inside the derivation above.
    const monthlyLimit = getMonthlyLimit(userTier);
    const monthlyUsed = await getMonthlyCreditsKV(userId);
    if (monthlyUsed >= monthlyLimit) {
      return { ok: false, response: limitReachedResponse({
        limitType: "monthly_credits",
        current: monthlyUsed,
        limit: monthlyLimit,
        tier: userTier,
      }) };
    }
    const weeklyLimit = getWeeklyLimit(userTier);
    const weeklyUsed = await getWeeklyCredits(userId);
    if (weeklyUsed >= weeklyLimit) {
      return { ok: false, response: limitReachedResponse({
        limitType: "weekly_credits",
        current: weeklyUsed,
        limit: weeklyLimit,
        tier: userTier,
      }) };
    }
    const platformKeyEnv = LLM_PROXY_PROVIDERS[proxyProvider].platformKeyEnv;
    if (!platformKeyEnv || !process.env[platformKeyEnv]) {
      // Platform key not configured on this deployment.
      console.error(`[opencode] platform key ${LLM_PROXY_PROVIDERS[proxyProvider].platformKeyEnv} is not configured`);
      return { ok: false, response: agentUnavailableResponse("no_provider_credentials") };
    }
  }
  const llmProxyToken = await mintLlmProxyToken({
    userId,
    projectId,
    turnId,
    provider: proxyProvider,
    credMode: hk ? "hackathon" : credMode === "byok" ? "byok" : "platform",
    modelId: selectedModel,
    modelAllowlist: [modelRef.modelID],
    ...(hk ? { hackathon: { hackathonId: hk.hackathon.id, modelId: hk.entry.id, harness: "opencode" as const } } : {}),
  });

  // ── Sandbox setup (idempotent, fast on warm boots) ───────────────────────
  // The panel shows these steps while it waits for the stream (startup-phase.ts).
  await noteStartupPhase(threadId, "sandbox");
  const installResult = await ensureOpenCodeInstalled(projectId, {
    onInstalling: () => noteStartupPhase(threadId, "installing"),
  });
  if (!installResult.ok) {
    return { ok: false, response: jsonError(500, installResult.error) };
  }

  await writeOpenCodeAuth(projectId, {
    codex: null,
    proxy: { providerID: modelRef.providerID, token: llmProxyToken },
  });
  await writeOpenCodeScripts(projectId);

  // Convex-specific tools/prompt gate on this — MuhKoo has a backend but no
  // Convex deploy/logs/table tools (mirrors projectUsesConvex).
  const usesConvex =
    project.backendType === "platform" || project.backendType === "user";
  const usesMuhkoo = project.backendType === "muhkoo";
  // Other threads' live agents share this sandbox — say so, so this agent
  // re-reads before editing and stays on its own task. Per-thread file: the
  // note differs between concurrently running threads.
  const otherAgents = awarenessNote(await otherRunningThreadTitles(projectId, threadId).catch(() => []));
  const appendPromptPath = await writeOpenCodeAppendPrompt(
    projectId,
    [
      buildOpenCodeAppendPrompt({
        platform: platform as "sandboxed-web" | "swift",
        hasBackend: usesConvex,
        usesMuhkoo,
        hasConvexEnv: usesConvex && Boolean(project.userConvexUrl || project.convexDeployUrl),
        revenuecatEnabled: REVENUECAT_ENABLED,
      }),
      otherAgents,
    ].filter(Boolean).join("\n\n"),
    threadId,
  );

  // ── Bridge config ─────────────────────────────────────────────────────────
  const sessionId = await getOpenCodeSessionId(threadId);
  const segmentId = await ensureThreadSegment(thread);
  const customTools = selectHostTools({
    platform,
    usesConvex,
    usesMuhkoo,
    hasGithub: Boolean(project.githubRepoOwner && project.githubRepoName),
    stripeEnabled: STRIPE_CONNECT_ENABLED,
    revenuecatEnabled: REVENUECAT_ENABLED,
  });

  // Always minted: it also authenticates the end-of-turn notify (server-side
  // save). The MCP host-tool server is only configured when there are tools.
  const toolToken = await mintToolToken({
    userId,
    projectId,
    threadId,
    turnId,
    backend: "opencode",
    segmentId,
  });

  const paths = await resolveOpenCodePaths(projectId);
  const configPath = `/tmp/.botflow-opencode-config-${turnId}.json`;
  // Per-thread path so the stop route can find it without knowing the turn
  // id; the prepare script clears any stale one.
  const abortPath = threadAbortFile(threadId);
  const eventFile = turnEventFile(turnId);

  const bridgeConfig = {
    prompt,
    ...(images.length ? { images } : {}),
    ...(sessionId ? { sessionId } : {}),
    model: modelRef,
    cwd: "/vercel/sandbox",
    appendPromptPath,
    opencodeBin: paths.binPath,
    abortPath,
    // Names this turn's workspace checkpoints (undo) and its summary.
    turnId,
    // Who pays, so a failure is worded for the right account.
    context: hk
      ? { provider: hk.entry.label, billing: "hackathon" }
      : {
          provider: PROVIDER_DISPLAY_NAME[MODEL_CONFIGS[selectedModel].provider] ?? "The model provider",
          billing: credMode === "byok" ? "api-key" : "credits",
        },
    // The provider points at /api/internal/llm-proxy with the bfap_ token
    // as the api key.
    ...(llmProxyToken && proxyProvider
      ? {
          provider: {
            id: modelRef.providerID,
            baseURL: hk
              ? sandboxProxyBase(origin, hk.entry)
              : `${llmProxyOrigin(origin)}/api/internal/llm-proxy/${proxyProvider}${LLM_PROXY_PROVIDERS[proxyProvider].sandboxBasePath}`,
            apiKey: llmProxyToken,
            // A custom endpoint isn't a provider OpenCode knows: it is declared
            // with the OpenAI-compatible adapter.
            ...(modelRef.providerID === HACKATHON_OPENCODE_PROVIDER
              ? { npm: "@ai-sdk/openai-compatible", name: hk?.hackathon.name ?? "Hackathon" }
              : {}),
            ...(process.env.VERCEL_ENV === "preview" &&
            process.env.VERCEL_AUTOMATION_BYPASS_SECRET
              ? {
                  headers: {
                    "x-vercel-protection-bypass": process.env.VERCEL_AUTOMATION_BYPASS_SECRET,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(customTools.length
      ? {
          mcp: {
            scriptPath: paths.mcpScriptPath,
            apiBase: origin,
            toolToken,
            tools: customTools,
            oauthProviderIds: customTools.includes("setup_oauth_provider")
              ? OAUTH_PROVIDER_IDS
              : [],
            // Preview deployments sit behind Vercel Deployment Protection,
            // which answers the sandbox's cookie-less tool callbacks with an
            // HTML auth page. Vercel injects this secret when "Protection
            // Bypass for Automation" is enabled; forward it ONLY on previews
            // (prod has no wall, and the secret must not enter prod
            // sandboxes — it's project-scoped).
            ...(process.env.VERCEL_ENV === "preview" &&
            process.env.VERCEL_AUTOMATION_BYPASS_SECRET
              ? { vercelBypass: process.env.VERCEL_AUTOMATION_BYPASS_SECRET }
              : {}),
          },
        }
      : {}),
  };

  const sandbox = await getOrCreatePersistentSandbox(projectId);

  // ── One bridge per THREAD ─────────────────────────────────────────────────
  // Same contract as the CC route: the bridge runs detached (it must survive
  // this route's maxDuration so the client can reattach), so a new turn kills
  // this thread's previous bridge — Claude Code OR OpenCode, they share the
  // thread's pidfile — revokes its tokens, sweeps stale artifacts, clears the
  // thread's abort sentinel, admits against sandbox capacity, and pre-creates
  // the event file for tail -f. Other threads' bridges keep running.
  if (!(await acquireThreadSpawnLock(threadId))) {
    revokeToolToken(toolToken).catch(() => {});
    if (llmProxyToken) revokeLlmProxyToken(llmProxyToken).catch(() => {});
    return { ok: false, response: threadBusyResponse() };
  }
  const prevTurn = await getTurnRecord(projectId, threadId).catch(() => null);
  const prepared = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", buildPrepareTurnScript(threadId, eventFile)],
  });
  const preparedOut = await prepared.stdout();
  const busy = parseThreadBusy(preparedOut);
  const refusal = busy ? null : parseCapacityRefusal(preparedOut);
  if (busy || refusal) {
    await releaseThreadSpawnLock(threadId);
    revokeToolToken(toolToken).catch(() => {});
    if (llmProxyToken) revokeLlmProxyToken(llmProxyToken).catch(() => {});
    return { ok: false, response: busy ? threadBusyResponse() : capacityResponse(refusal!.running) };
  }
  if (prevTurn?.toolToken) {
    revokeToolToken(prevTurn.toolToken).catch(() => {});
  }
  if (prevTurn?.llmProxyToken) {
    revokeLlmProxyToken(prevTurn.llmProxyToken).catch(() => {});
  }

  await sandbox.writeFiles([
    {
      path: configPath,
      content: Buffer.from(JSON.stringify(bridgeConfig), "utf-8"),
    },
  ]);

  // ── Spawn the bridge ────────────────────────────────────────────────────
  await noteStartupPhase(threadId, "launching");
  const cmd = await sandbox.runCommand({
    cmd: "node",
    args: [paths.bridgePath],
    cwd: "/vercel/sandbox",
    env: {
      BOTFLOW_CONFIG_PATH: configPath,
      BOTFLOW_EVENT_FILE: eventFile,
      BOTFLOW_PID_FILE: threadPidFile(threadId),
      // Messages sent into this turn while it runs land here (steer.ts).
      BOTFLOW_STEER_DIR: threadSteerDir(threadId),
      BOTFLOW_API_BASE: origin,
      BOTFLOW_TURN_TOKEN: toolToken,
      ...((await wantsProgressBeacon(userId)) ? { BOTFLOW_PROGRESS_BEACON: "1" } : {}),
      ...(process.env.VERCEL_ENV === "preview" && process.env.VERCEL_AUTOMATION_BYPASS_SECRET
        ? { BOTFLOW_VERCEL_BYPASS: process.env.VERCEL_AUTOMATION_BYPASS_SECRET }
        : {}),
    },
    detached: true,
  });

  // Register the turn so later requests can find it: the reattach route tails
  // its event file after this route dies at maxDuration, and the next turn's
  // spawn (or the stop route) kills the bridge + revokes the token.
  //
  // NOTE deliberately NO req.signal abort here (an earlier iteration touched
  // the abort sentinel on client abort): a dropped connection is usually a
  // network blip / tab reload / this route's own teardown — killing the turn
  // for it would defeat reattach. Explicit stops go through the stop route,
  // whose SIGTERM the bridge answers by aborting the opencode session.
  const spawningUserMessageId = extractCurrentUserMessageId(messages);
  await setTurnRecord(projectId, {
    turnId,
    threadId,
    userId,
    backend: "opencode",
    ...(spawningUserMessageId ? { userMessageId: spawningUserMessageId } : {}),
    eventFile,
    startedAt: Date.now(),
    toolToken,
    ...(llmProxyToken ? { llmProxyToken } : {}),
  }).catch(() => {});
  await releaseThreadSpawnLock(threadId);
  // From here the bridge reports its own steps on the stream.
  await clearStartupPhase(threadId);

  // Thread bookkeeping: status/ordering, a title from the first prompt, and
  // the prompt itself saved server-side (attributed to its author).
  await noteTurnStarted(threadId).catch(() => {});
  if (userPrompt) await setTitleIfEmpty(thread, userPrompt).catch(() => {});
  const lastMessage = messages[messages.length - 1];
  if (lastMessage?.role === "user") {
    await saveUserMessage(threadId, segmentId, lastMessage, userId).catch((err) =>
      console.error("[opencode] failed to save the user message:", err),
    );
  }

  // Turn marker: proxied usage rows are per-REQUEST (countTurn:false at the
  // proxy), so the turn itself is counted once here — codex turns included,
  // for a consistent agentTurns meaning across backends.
  // (A hackathon turn isn't the user's usage: the hackathon's ledger has it.)
  if (!hk) recordTokenUsage(userId, selectedModel, 0, 0, 0, 0, 0).catch(() => {});

  // The live stream is built only when a caller wants it (the agent route);
  // a server-started turn (queue drain) just leaves the detached bridge running.
  return {
    ok: true,
    turnId,
    threadId,
    toResponse: () => {
      // ── Stream stdout NDJSON → AI SDK UIMessageStream ───────────────────────
      const stream = createUIMessageStream<UIMessage>({
        execute: async ({ writer }) => {
          const translator = createOpenCodeTranslator(writer, { messageId: assistantMessageIdForTurn(turnId) });
          let buffer = "";
          let lastSessionIdSeen: string | null = null;
          let endedNormally = false;

          try {
            for await (const log of cmd.logs()) {
              if (log.stream !== "stdout") continue;
              buffer += log.data;
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const line of lines) {
                if (!line) continue;
                let event: OpenCodeBridgeEvent;
                try {
                  event = JSON.parse(line) as OpenCodeBridgeEvent;
                } catch {
                  writer.write({
                    type: "error",
                    errorText: `Unparseable bridge output: ${line.slice(0, 200)}`,
                  } satisfies UIMessageChunk);
                  continue;
                }
                if (event.type === "session_started") {
                  lastSessionIdSeen = event.sessionId;
                  // Persist EAGERLY — the `finally` below never runs when the
                  // platform hard-kills this route at maxDuration, and losing the
                  // session pointer forces the continuation turn to start a fresh
                  // session and rediscover all its context.
                  setOpenCodeSessionId(threadId, event.sessionId).catch(() => {});
                }
                translator.push(event);
                if (event.type === "end_turn") {
                  endedNormally = true;
                  markTurnEnded(projectId, threadId, turnId).catch(() => {});
                  break;
                }
                if (event.type === "error") {
                  // The bridge emits `error` only when it's exiting — mark the
                  // turn dead so the client falls back to a fresh continuation
                  // instead of trying to reattach to a corpse.
                  markTurnDead(projectId, threadId, turnId).catch(() => {});
                  break;
                }
              }
              if (endedNormally) break;
            }
          } catch (err) {
            // This viewer's pipe to the sandbox broke; the turn itself may be
            // fine. Report it without closing the turn's open work (the
            // client reattaches and rebuilds the message from the event file).
            writer.write({
              type: "error",
              errorText: err instanceof Error ? err.message : String(err),
            } satisfies UIMessageChunk);
          } finally {
            translator.end();
            if (lastSessionIdSeen) {
              // Backstop persist (the eager write above already ran on the happy
              // path; this covers exotic orderings). Non-fatal.
              try {
                await setOpenCodeSessionId(threadId, lastSessionIdSeen);
              } catch {
                // Non-fatal.
              }
            }
            // Deliberately NO token revocation here: the bridge runs detached and
            // legitimately outlives this route (maxDuration kill, client
            // disconnect) — revoking on stream teardown would cut off a live
            // turn's tool access mid-flight. The token TTL slides on use and is
            // revoked explicitly by the next turn's spawn or the stop route.
            //
            // Config cleanup only on a NORMAL end — on an early teardown the
            // bridge may not have read it yet. Stale configs are swept by the
            // next turn's prepare script.
            if (endedNormally) {
              sandbox
                .runCommand({ cmd: "sh", args: ["-c", `rm -f ${configPath} ${abortPath}`] })
                .catch(() => {});
            }
          }
        },
        onError: (err) => (err instanceof Error ? err.message : String(err)),
      });

      return createUIMessageStreamResponse({ stream });
    },
  };
}
