/**
 * Codex turn starter — OpenAI models on the user's ChatGPT plan, run by
 * OpenAI's own Codex agent (`codex app-server`) inside the project's sandbox.
 *
 * Like Claude Code on a Claude plan, the plan's credential never enters the
 * sandbox: Codex is configured with a custom model provider whose base URL is
 * the LLM proxy (/api/internal/llm-proxy/codex) and whose key is a turn-scoped
 * bfap_ token. The proxy adds the user's ChatGPT access token (refreshed
 * server-side) and account id. So a shared project can use it like any other.
 *
 * Used by /api/agent/codex (which streams the turn) and the thread queue
 * drain. Same shape as the OpenCode starter (turn-start/opencode.ts): derive,
 * prepare the sandbox, admit, spawn the detached bridge, register the turn.
 */
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
  type UIMessageChunk,
} from "ai";

import { getUserCredentials, setUserCredentials } from "@/lib/user-credentials";
import { getFreshCodexCredentials, shouldAdoptSandboxCodexAuth } from "@/lib/codex-oauth";
import { personalSandboxCredentialsAllowed, withPersonalSandboxCredential } from "@/lib/sandbox-credentials";
import { readOpenCodeAuth, removeLegacyOpenCodeCodexAuth } from "@/lib/agent/opencode/setup";
import { getOrCreatePersistentSandbox } from "@/lib/vercel-sandbox";
import { MODEL_CONFIGS } from "@/lib/agent/models";
import { getUserTier } from "@/lib/tier";
import { recordTokenUsage } from "@/lib/usage";
import { REVENUECAT_ENABLED, STRIPE_CONNECT_ENABLED } from "@/lib/feature-flags";
import { OAUTH_PROVIDER_IDS } from "@/lib/oauth-providers/registry";
import { deriveAgentBackend } from "@/lib/agent/derive-backend";
import { credFlagsFromUserCredentials } from "@/lib/agent/backend-resolution";
import { mintLlmProxyToken, revokeLlmProxyToken, llmProxyOrigin } from "@/lib/agent/llm-proxy/token";
import { ensureCodexInstalled, resolveCodexPaths, writeCodexScripts } from "@/lib/agent/codex/setup";
import { buildCodexDeveloperInstructions } from "@/lib/agent/codex/system-prompt";
import { getCodexSessionId, setCodexSessionId } from "@/lib/agent/codex/session-store";
import { createCodexTranslator, type CodexBridgeEvent } from "@/lib/agent/codex/translator";
import { mintToolToken, revokeToolToken } from "@/lib/agent/claude-code/tool-token";
import {
  buildPrepareTurnScript,
  parseCapacityRefusal,
  parseThreadBusy,
  threadAbortFile,
  threadPidFile,
  threadSteerDir,
  turnEventFile,
} from "@/lib/agent/claude-code/bridge-control";
import { getTurnRecord, setTurnRecord, markTurnEnded, markTurnDead } from "@/lib/agent/claude-code/turn-registry";
import { selectHostTools } from "@/lib/agent/host-tools/definitions";
import {
  awarenessNote,
  ensureThreadSegment,
  noteTurnStarted,
  otherRunningThreadTitles,
  setTitleIfEmpty,
  threadModel,
} from "@/lib/agent/threads";
import { assistantMessageIdForTurn, saveUserMessage } from "@/lib/agent/turn-persistence";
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

const SANDBOX_CWD = "/vercel/sandbox";

export async function startCodexTurn(ctx: TurnStartContext): Promise<TurnStartResult> {
  const { userId, projectId, platform, messages, project, thread, origin } = ctx;
  const threadId = thread.id;
  const selectedModel = threadModel(thread, project);

  const creds = await getUserCredentials(userId);
  const userTier = await getUserTier(userId);
  // Re-derive server-side: the routing decision is never the client's.
  const derived = deriveAgentBackend({
    model: selectedModel,
    platform,
    creds: credFlagsFromUserCredentials(creds),
    tier: userTier,
  });
  if (derived.backend !== "codex") {
    return { ok: false, response: agentUnavailableResponse("backend_mismatch") };
  }
  if (!derived.runnable) {
    return { ok: false, response: agentUnavailableResponse(derived.reason) };
  }

  // A ChatGPT sign-in that can't be refreshed would only fail at the first
  // model request, after the whole sandbox setup: say so now.
  const signIn = {
    codexOAuthAccessToken: creds.codexOAuthAccessToken,
    codexOAuthRefreshToken: creds.codexOAuthRefreshToken,
    codexOAuthExpiresAt: creds.codexOAuthExpiresAt,
  };
  if (!(await getFreshCodexCredentials(signIn, userId))) {
    // Before giving up: a newer pair may be left in this sandbox from the
    // old OpenCode path (a rotation its route never saved).
    await retireLegacyCodexAuth(projectId, userId, project, signIn).catch(() => {});
    if (!(await getFreshCodexCredentials(await getUserCredentials(userId), userId))) {
      return { ok: false, response: agentUnavailableResponse("codex_reconnect") };
    }
  }

  const userPrompt = extractCurrentUserText(messages);
  const supportsImages = MODEL_CONFIGS[selectedModel].supportsImages;
  const imageParts = supportsImages ? extractCurrentUserImageParts(messages) : [];
  const images = imageParts.length ? await fetchPromptImages(imageParts) : [];
  if (!userPrompt && images.length === 0) {
    return { ok: false, response: jsonError(400, "No user text or image in last message") };
  }
  // Given to Codex only when it can't resume the thread's conversation (the
  // bridge decides): a resumed thread already has it all.
  const preamble = buildPriorConversationPreamble(messages);

  const turnId = Math.random().toString(36).slice(2, 10);
  const modelId = MODEL_CONFIGS[selectedModel].apiModelId;
  const llmProxyToken = await mintLlmProxyToken({
    userId,
    projectId,
    turnId,
    provider: "codex",
    credMode: "oauth",
    modelId: selectedModel,
    modelAllowlist: [modelId],
  });

  // Everything below until the bridge is registered may throw (sandbox
  // calls): the turn's tokens must not outlive a turn that never started.
  let toolToken: string | null = null;
  let registered = false;
  try {
    return await prepareAndSpawn();
  } finally {
    if (!registered) {
      revokeLlmProxyToken(llmProxyToken).catch(() => {});
      if (toolToken) revokeToolToken(toolToken).catch(() => {});
    }
  }

  async function prepareAndSpawn(): Promise<TurnStartResult> {
    // ── Sandbox setup (idempotent, fast on warm boots) ───────────────────────
    await noteStartupPhase(threadId, "sandbox");
    const installed = await ensureCodexInstalled(projectId, {
      onInstalling: () => noteStartupPhase(threadId, "installing"),
    });
    if (!installed.ok) {
      return { ok: false, response: jsonError(500, installed.error) };
    }
    await writeCodexScripts(projectId);
    // No real ChatGPT token stays in a sandbox from the old OpenCode path.
    await retireLegacyCodexAuth(projectId, userId, project, signIn).catch((err) =>
      console.warn("[codex] could not retire a legacy ChatGPT sign-in:", err),
    );

    const usesConvex = project.backendType === "platform" || project.backendType === "user";
    const usesMuhkoo = project.backendType === "muhkoo";
    const otherAgents = awarenessNote(await otherRunningThreadTitles(projectId, threadId).catch(() => []));
    const developerInstructions = [
      buildCodexDeveloperInstructions({
        platform: platform as "sandboxed-web" | "swift",
        hasBackend: usesConvex,
        usesMuhkoo,
        hasConvexEnv: usesConvex && Boolean(project.userConvexUrl || project.convexDeployUrl),
        revenuecatEnabled: REVENUECAT_ENABLED,
      }),
      otherAgents,
    ].filter(Boolean).join("\n\n");

    // ── Bridge config ─────────────────────────────────────────────────────────
    const sessionId = await getCodexSessionId(threadId);
    const segmentId = await ensureThreadSegment(thread);
    const customTools = selectHostTools({
      platform,
      usesConvex,
      usesMuhkoo,
      hasGithub: Boolean(project.githubRepoOwner && project.githubRepoName),
      stripeEnabled: STRIPE_CONNECT_ENABLED,
      revenuecatEnabled: REVENUECAT_ENABLED,
    });
    toolToken = await mintToolToken({ userId, projectId, threadId, turnId, backend: "codex", segmentId });

    const paths = await resolveCodexPaths(projectId);
    const configPath = `/tmp/.botflow-codex-config-${turnId}.json`;
    const abortPath = threadAbortFile(threadId);
    const eventFile = turnEventFile(turnId);
    const vercelBypass =
      process.env.VERCEL_ENV === "preview" && process.env.VERCEL_AUTOMATION_BYPASS_SECRET
        ? process.env.VERCEL_AUTOMATION_BYPASS_SECRET
        : null;

    const bridgeConfig = {
      prompt: userPrompt,
      ...(preamble ? { preamble } : {}),
      ...(images.length ? { images } : {}),
      ...(sessionId ? { sessionId } : {}),
      model: modelId,
      cwd: SANDBOX_CWD,
      codexBin: paths.binPath,
      codexHome: paths.codexHome,
      abortPath,
      developerInstructions,
      turnId,
      context: { provider: "OpenAI", billing: "chatgpt-plan" },
      provider: {
        baseURL: `${llmProxyOrigin(origin)}/api/internal/llm-proxy/codex`,
        token: llmProxyToken,
        ...(vercelBypass ? { headers: { "x-vercel-protection-bypass": vercelBypass } } : {}),
      },
      ...(customTools.length
        ? {
            mcp: {
              scriptPath: paths.mcpScriptPath,
              apiBase: origin,
              toolToken: toolToken!,
              tools: customTools,
              oauthProviderIds: customTools.includes("setup_oauth_provider") ? OAUTH_PROVIDER_IDS : [],
              ...(vercelBypass ? { vercelBypass } : {}),
            },
          }
        : {}),
    };

    const sandbox = await getOrCreatePersistentSandbox(projectId);

    // ── One bridge per THREAD (same contract as the other agents) ────────────
    if (!(await acquireThreadSpawnLock(threadId))) {
      return { ok: false, response: threadBusyResponse() };
    }
    const prevTurn = await getTurnRecord(projectId, threadId).catch(() => null);
    const prepared = await sandbox.runCommand({ cmd: "sh", args: ["-c", buildPrepareTurnScript(threadId, eventFile)] });
    const preparedOut = await prepared.stdout();
    const busy = parseThreadBusy(preparedOut);
    const refusal = busy ? null : parseCapacityRefusal(preparedOut);
    if (busy || refusal) {
      await releaseThreadSpawnLock(threadId);
      return { ok: false, response: busy ? threadBusyResponse() : capacityResponse(refusal!.running) };
    }
    if (prevTurn?.toolToken) revokeToolToken(prevTurn.toolToken).catch(() => {});
    if (prevTurn?.llmProxyToken) revokeLlmProxyToken(prevTurn.llmProxyToken).catch(() => {});

    await sandbox.writeFiles([{ path: configPath, content: Buffer.from(JSON.stringify(bridgeConfig), "utf-8") }]);

    // ── Spawn the bridge ──────────────────────────────────────────────────────
    await noteStartupPhase(threadId, "launching");
    const cmd = await sandbox.runCommand({
      cmd: "node",
      args: [paths.bridgePath],
      cwd: SANDBOX_CWD,
      env: {
        BOTFLOW_CONFIG_PATH: configPath,
        BOTFLOW_EVENT_FILE: eventFile,
        BOTFLOW_PID_FILE: threadPidFile(threadId),
        BOTFLOW_STEER_DIR: threadSteerDir(threadId),
        BOTFLOW_API_BASE: origin,
        BOTFLOW_TURN_TOKEN: toolToken!,
        ...((await wantsProgressBeacon(userId)) ? { BOTFLOW_PROGRESS_BEACON: "1" } : {}),
        ...(vercelBypass ? { BOTFLOW_VERCEL_BYPASS: vercelBypass } : {}),
      },
      detached: true,
    });

    const spawningUserMessageId = extractCurrentUserMessageId(messages);
    await setTurnRecord(projectId, {
      turnId,
      threadId,
      userId,
      backend: "codex",
      ...(spawningUserMessageId ? { userMessageId: spawningUserMessageId } : {}),
      eventFile,
      startedAt: Date.now(),
      toolToken: toolToken!,
      llmProxyToken,
    }).catch(() => {});
    // From here the turn exists: its end (or the next turn) revokes its tokens.
    registered = true;
    await releaseThreadSpawnLock(threadId);
    await clearStartupPhase(threadId);

    await noteTurnStarted(threadId).catch(() => {});
    if (userPrompt) await setTitleIfEmpty(thread, userPrompt).catch(() => {});
    const lastMessage = messages[messages.length - 1];
    if (lastMessage?.role === "user") {
      await saveUserMessage(threadId, segmentId, lastMessage, userId).catch((err) =>
        console.error("[codex] failed to save the user message:", err),
      );
    }
    // Turn marker (proxied rows are per request): counted once per turn.
    recordTokenUsage(userId, selectedModel, 0, 0, 0, 0, 0).catch(() => {});

    return {
      ok: true,
      turnId,
      threadId,
      toResponse: () => {
        const stream = createUIMessageStream<UIMessage>({
          execute: async ({ writer }) => {
            const translator = createCodexTranslator(writer, { messageId: assistantMessageIdForTurn(turnId) });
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
                  let event: CodexBridgeEvent;
                  try {
                    event = JSON.parse(line) as CodexBridgeEvent;
                  } catch {
                    writer.write({ type: "error", errorText: `Unparseable bridge output: ${line.slice(0, 200)}` } satisfies UIMessageChunk);
                    continue;
                  }
                  if (event.type === "session_started") {
                    lastSessionIdSeen = event.sessionId;
                    // Eagerly: this route can be hard-killed at maxDuration.
                    setCodexSessionId(threadId, event.sessionId).catch(() => {});
                  }
                  translator.push(event);
                  if (event.type === "end_turn") {
                    endedNormally = true;
                    markTurnEnded(projectId, threadId, turnId).catch(() => {});
                    break;
                  }
                  if (event.type === "error") {
                    markTurnDead(projectId, threadId, turnId).catch(() => {});
                    break;
                  }
                }
                if (endedNormally) break;
              }
            } catch (err) {
              // This viewer's pipe broke; the turn may be fine (the client reattaches).
              writer.write({ type: "error", errorText: err instanceof Error ? err.message : String(err) } satisfies UIMessageChunk);
            } finally {
              translator.end();
              if (lastSessionIdSeen) await setCodexSessionId(threadId, lastSessionIdSeen).catch(() => {});
              // No token revocation here: the bridge is detached and outlives
              // this route; the next turn's spawn or the stop route revokes.
              if (endedNormally) {
                sandbox.runCommand({ cmd: "sh", args: ["-c", `rm -f ${configPath} ${abortPath}`] }).catch(() => {});
              }
            }
          },
          onError: (err) => (err instanceof Error ? err.message : String(err)),
        });
        return createUIMessageStreamResponse({ stream });
      },
    };
  }
}

/**
 * The OpenCode path used to keep real ChatGPT tokens in the sandbox's
 * OpenCode auth file. On a Codex turn: adopt such a pair when it is newer
 * than the stored one (a rotation its route never saved; only in a project
 * that has never been shared, and under the sandbox credential lock), then
 * delete it, so nothing personal stays in the sandbox.
 */
async function retireLegacyCodexAuth(
  projectId: string,
  userId: string,
  project: Parameters<typeof personalSandboxCredentialsAllowed>[0],
  stored: { codexOAuthRefreshToken: string | null; codexOAuthExpiresAt: number | null },
): Promise<void> {
  if (personalSandboxCredentialsAllowed(project)) {
    const read = await withPersonalSandboxCredential(
      projectId,
      async () => (await readOpenCodeAuth(projectId))?.openai as
        | { type?: string; access?: string; refresh?: string; expires?: number }
        | undefined,
      { mode: "read" },
    ).catch(() => null);
    const openai = read && read.ok ? read.value : undefined;
    if (
      openai?.type === "oauth" &&
      shouldAdoptSandboxCodexAuth(openai, { refreshToken: stored.codexOAuthRefreshToken, expiresAt: stored.codexOAuthExpiresAt })
    ) {
      await setUserCredentials(userId, {
        codexOAuthAccessToken: openai.access,
        codexOAuthRefreshToken: openai.refresh,
        codexOAuthExpiresAt: openai.expires ?? null,
      });
    }
  }
  await removeLegacyOpenCodeCodexAuth(projectId);
}
