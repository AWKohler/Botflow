/**
 * OpenCode turn starter — runs every model that Claude Code doesn't. Drives
 * an `opencode` subprocess inside the project's sandbox. Provider traffic goes
 * through the LLM proxy (the sandbox holds a turn-scoped token; BYOK keys and
 * platform server keys never enter it); Codex/ChatGPT-plan OAuth is the one
 * credential written into the sandbox's OpenCode auth store. Personal-
 * credential Anthropic traffic is refused (it derives to Claude Code per
 * Anthropic's ToS).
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
  setUserCredentials,
} from "@/lib/user-credentials";
import {
  getFreshCodexCredentials,
  shouldAdoptSandboxCodexAuth,
} from "@/lib/codex-oauth";
import {
  SandboxCredentialLockTimeout,
  SandboxCredentialLockUnavailable,
  personalSandboxCredentialsAllowed,
  withPersonalSandboxCredential,
} from "@/lib/sandbox-credentials";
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
  USE_TOGETHER_KIMI,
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
  readOpenCodeAuth,
  SandboxSharedError,
  SandboxCredentialWriteExpired,
  SandboxCredentialNotDispatched,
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
import { wantsProgressBeacon } from "@/lib/native/agent-push";

/**
 * Start one turn on this agent in a thread: derive and check credentials,
 * prepare the sandbox, admit against capacity, spawn the detached bridge and
 * register the turn. Called by the agent route (which streams the result) and
 * by the thread queue drain (which doesn't). Never throws for expected
 * refusals — they come back as `{ ok: false, response }`.
 */
export async function startOpenCodeTurn(ctx: TurnStartContext): Promise<TurnStartResult> {
  const { userId, projectId, platform, messages, project, thread, origin } = ctx;
  const threadId = thread.id;

  const selectedModel = threadModel(thread, project);

  const creds = await getUserCredentials(userId);
  const credFlags = credFlagsFromUserCredentials(creds);
  // Codex (ChatGPT-plan) sign-in puts REAL tokens in the sandbox. A project
  // that has ever been shared never gets one (src/lib/sandbox-credentials.ts):
  // OpenAI models run on the user's own key or platform mode instead, both of
  // which ride the LLM proxy (the sandbox only ever holds a bfap_ token).
  const codexBlocked = !personalSandboxCredentialsAllowed(project);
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
    useTogetherKimi: USE_TOGETHER_KIMI,
    codexBlocked,
  });
  if (derived.backend !== "opencode") {
    return { ok: false, response: agentUnavailableResponse("backend_mismatch") };
  }
  if (!derived.runnable) {
    return { ok: false, response: agentUnavailableResponse(derived.reason) };
  }
  // Never silently move a turn off the user's ChatGPT plan onto their API
  // key or plan credits: only proceed if the client already showed it.
  if (derived.reason.startsWith("codex_blocked_") && ctx.expectedRoutingReason !== derived.reason) {
    return {
      ok: false,
      response: agentUnavailableResponse(
        // No routing info at all (e.g. a client that doesn't send it): a
        // plain explanation instead of "send again", which couldn't work.
        ctx.expectedRoutingReason ? "codex_shared_project" : "codex_shared_project_unacknowledged",
        { derivedReason: derived.reason },
      ),
    };
  }

  const modelRef = resolveOpenCodeModel(selectedModel, { useTogetherKimi: USE_TOGETHER_KIMI });

  const userPrompt = extractCurrentUserText(messages);
  // Resolve attached images server-side (self-contained payload; the sandbox
  // may not reach the upload CDN) — skipped entirely for text-only models.
  const supportsImages = MODEL_CONFIGS[selectedModel].supportsImages;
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

  // ── Credential mode + surface ─────────────────────────────────────────────
  // codex-oauth: the ONE documented stay-in-sandbox exception (opencode's
  //   ChatGPT-plan plugin can't be redirected at 1.17.13) — real tokens,
  //   existing rotation machinery, no proxy.
  // byok/platform: the sandbox gets a bfap_ LLM-proxy token; the real key
  //   (the user's or the platform's) is injected server-side at
  //   /api/internal/llm-proxy/<provider>, which also meters + bills
  //   platform-mode requests.
  const turnId = Math.random().toString(36).slice(2, 10);
  const credMode = openCodeCredModeForModel(selectedModel, codexBlocked ? { ...credFlags, hasCodexOAuth: false } : credFlags, USE_TOGETHER_KIMI);
  const useCodex = credMode === "codex-oauth";

  const proxyProvider = proxyProviderForOpenCodeId(modelRef.providerID);
  let llmProxyToken: string | null = null;
  if (!useCodex) {
    if (!proxyProvider) {
      return { ok: false, response: agentUnavailableResponse("no_provider_credentials") }; // unmappable — cannot happen for registry models
    }
    if (credMode === null) {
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
      if (!process.env[LLM_PROXY_PROVIDERS[proxyProvider].platformKeyEnv]) {
        // Platform key not configured on this deployment.
        console.error(`[opencode] platform key ${LLM_PROXY_PROVIDERS[proxyProvider].platformKeyEnv} is not configured`);
        return { ok: false, response: agentUnavailableResponse("no_provider_credentials") };
      }
    }
    llmProxyToken = await mintLlmProxyToken({
      userId,
      projectId,
      turnId,
      provider: proxyProvider,
      credMode: credMode === "byok" ? "byok" : "platform",
      modelId: selectedModel,
      modelAllowlist: [modelRef.modelID],
    });
  }

  // ── Sandbox setup (idempotent, fast on warm boots) ───────────────────────
  // The panel shows these steps while it waits for the stream (startup-phase.ts).
  await noteStartupPhase(threadId, "sandbox");
  const installResult = await ensureOpenCodeInstalled(projectId, {
    onInstalling: () => noteStartupPhase(threadId, "installing"),
  });
  if (!installResult.ok) {
    return { ok: false, response: jsonError(500, installResult.error) };
  }

  // Codex credentials are adopted, refreshed and written ONLY under the
  // project's sandbox-credential lock, and only while the project has never
  // been shared — so they can never land in (or be read back from) a sandbox
  // someone else can use, even if a share races this turn.
  let writtenRefreshToken: string | null = null;
  if (useCodex) {
    let locked;
    try {
      locked = await withPersonalSandboxCredential(projectId, async (claim) => {
        const codex = await resolveCodexCredentialsForTurn(projectId, userId, creds);
        if (!codex) return null;
        await writeOpenCodeAuth(
          projectId,
          {
            codex: { accessToken: codex.accessToken, refreshToken: codex.refreshToken, expiresAt: codex.expiresAt },
            proxy: null,
          },
          // A minute inside the in-flight window, by the sandbox's clock.
          { notAfter: new Date(claim.until.getTime() - 60_000) },
        );
        return codex;
      });
    } catch (err) {
      if (err instanceof SandboxCredentialLockTimeout) {
        return { ok: false, response: settlingResponse("This project is busy changing its sharing settings. Try again in a moment.") };
      }
      if (err instanceof SandboxCredentialLockUnavailable) {
        return { ok: false, response: jsonError(503, "ChatGPT sign-in isn't available on this deployment (it needs Redis). Pick a different model.") };
      }
      // The sandbox's own fence refused the write: it was shared meanwhile.
      if (err instanceof SandboxSharedError) {
        return { ok: false, response: agentUnavailableResponse("codex_shared_project") };
      }
      if (err instanceof SandboxCredentialNotDispatched) {
        return { ok: false, response: settlingResponse("This project's sandbox couldn't be reached. Try again in a moment.") };
      }
      if (err instanceof SandboxCredentialWriteExpired) {
        return { ok: false, response: jsonError(503, "Setting up this turn took too long. Send your message again.") };
      }
      throw err;
    }
    if (!locked.ok) {
      if (locked.reason === "busy") {
        // An earlier setup in this project ended without a clear result and
        // may still be finishing; its window closes within a few minutes.
        return { ok: false, response: settlingResponse("This project's previous ChatGPT setup is still settling. Try again in a few minutes.") };
      }
      return { ok: false, response: agentUnavailableResponse("codex_shared_project") };
    }
    if (!locked.value) {
      // The refresh failed (expired or revoked sign-in) — ask the user to
      // reconnect instead of starting a turn that can only 401.
      return { ok: false, response: agentUnavailableResponse("codex_reconnect") };
    }
    writtenRefreshToken = locked.value.refreshToken ?? null;
  } else {
    await writeOpenCodeAuth(projectId, {
      codex: null,
      proxy: llmProxyToken
        ? { providerID: modelRef.providerID, token: llmProxyToken }
        : null,
    });
  }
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
    context: {
      provider: PROVIDER_DISPLAY_NAME[MODEL_CONFIGS[selectedModel].provider] ?? "The model provider",
      billing: useCodex ? "chatgpt-plan" : credMode === "byok" ? "api-key" : "credits",
    },
    // Proxied modes point the provider at /api/internal/llm-proxy with the
    // bfap_ token as the api key; codex-oauth mode omits this (auth.json
    // carries the real ChatGPT tokens — the documented exception).
    ...(llmProxyToken && proxyProvider
      ? {
          provider: {
            id: modelRef.providerID,
            baseURL: `${llmProxyOrigin(origin)}/api/internal/llm-proxy/${proxyProvider}${LLM_PROXY_PROVIDERS[proxyProvider].sandboxBasePath}`,
            apiKey: llmProxyToken,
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
  recordTokenUsage(userId, selectedModel, 0, 0, 0, 0, 0).catch(() => {});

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
            // Codex refresh-token rotation: if opencode refreshed mid-turn, the
            // sandbox auth.json holds the new pair and our stored refresh token
            // is dead. Persist the rotation so the next turn's server-side
            // refresh doesn't 401.
            //
            // Under the credential lock and only while the project has never
            // been shared: once anyone else could have touched the sandbox,
            // its auth file is untrusted and nothing is adopted from it (the
            // share itself purged it).
            if (useCodex && writtenRefreshToken) {
              // Read under the lock; adopt only what survives the re-check
              // after the read (never from inside the read itself).
              withPersonalSandboxCredential(
                projectId,
                async () => (await readOpenCodeAuth(projectId))?.openai as
                  | { type?: string; access?: string; refresh?: string; expires?: number }
                  | undefined,
                { mode: "read" },
              )
                .then(async (read) => {
                  const openai = read.ok ? read.value : undefined;
                  if (
                    openai?.type === "oauth" &&
                    openai.refresh &&
                    openai.access &&
                    openai.refresh !== writtenRefreshToken
                  ) {
                    await setUserCredentials(userId, {
                      codexOAuthAccessToken: openai.access,
                      codexOAuthRefreshToken: openai.refresh,
                      codexOAuthExpiresAt: openai.expires ?? null,
                    });
                  }
                })
                .catch((err) => console.warn("[opencode] codex post-turn sync failed:", err));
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

/**
 * The Codex credential set for this turn. Recovers a mid-turn rotation a
 * killed route never persisted (the post-turn sync can't run when the
 * platform hard-kills the route at maxDuration, so a rotation from the
 * PREVIOUS turn may exist only in the sandbox's auth.json), then refreshes
 * proactively: the set is written at turn start and must survive the whole
 * turn, and a refresh ROTATES the refresh token, so the sandbox gets the
 * whole fresh set — never a new access token with a dead refresh token.
 *
 * Reads the sandbox, so callers MUST hold the sandbox credential lock via
 * withPersonalSandboxCredential (never-shared projects only).
 */
async function resolveCodexCredentialsForTurn(
  projectId: string,
  userId: string,
  creds: Awaited<ReturnType<typeof getUserCredentials>>,
) {
  let codexAuth = {
    codexOAuthAccessToken: creds.codexOAuthAccessToken,
    codexOAuthRefreshToken: creds.codexOAuthRefreshToken,
    codexOAuthExpiresAt: creds.codexOAuthExpiresAt,
  };
  try {
    const sandboxAuth = await readOpenCodeAuth(projectId);
    const openai = sandboxAuth?.openai as
      | { type?: string; access?: string; refresh?: string; expires?: number }
      | undefined;
    // Only a NEWER pair (OpenCode rotated mid-turn) — never the older one
    // left behind after our own refresh or a fresh sign-in.
    if (
      openai?.type === "oauth" &&
      shouldAdoptSandboxCodexAuth(openai, {
        refreshToken: creds.codexOAuthRefreshToken,
        expiresAt: creds.codexOAuthExpiresAt,
      })
    ) {
      codexAuth = {
        codexOAuthAccessToken: openai.access!,
        codexOAuthRefreshToken: openai.refresh!,
        codexOAuthExpiresAt: openai.expires ?? null,
      };
      await setUserCredentials(userId, {
        codexOAuthAccessToken: openai.access,
        codexOAuthRefreshToken: openai.refresh,
        codexOAuthExpiresAt: openai.expires ?? null,
      }).catch(() => {});
    }
  } catch {
    // No sandbox / no auth file yet — nothing to recover.
  }
  return getFreshCodexCredentials(codexAuth, userId);
}

/** 503 with reason "codex_settling": a transient wait on the project's
 *  credential state. The thread queue puts such a message back to retry. */
function settlingResponse(message: string): Response {
  return new Response(JSON.stringify({ error: message, reason: "codex_settling" }), {
    status: 503,
    headers: { "Content-Type": "application/json" },
  });
}
