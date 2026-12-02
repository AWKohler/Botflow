/**
 * GET /api/agent/claude-code/reattach?projectId=...&threadId=...[&turnId=...]
 *
 * Re-attach to a thread's current in-sandbox agent turn — Claude Code OR
 * OpenCode (the URL predates the second backend; the turn record's `backend`
 * field picks the right translator). Both bridges run detached in the
 * sandbox and tee every NDJSON event to a per-turn file, so when the
 * ORIGINAL streaming route dies at maxDuration (or the client's connection
 * drops) the turn keeps going — only the viewer's pipe broke. This route
 * replays that file from the beginning and keeps following it while the
 * bridge lives, translated into the same UIMessageStream the original POST
 * produced.
 *
 * The client (AgentPanel) calls this via useChat's resumeStream() after
 * dropping its partial assistant message, so the replay rebuilds the whole
 * turn's message in place — no auto-continue nudge, no second agent.
 *
 * Responses:
 *   204            — nothing to reattach to (no record, or the turn is dead)
 *   UIMessageStream — replay + live follow; ends when the bridge exits or
 *                     this route hits its own maxDuration (client re-calls)
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import {
  createUIMessageStream,
  createUIMessageStreamResponse,
  type UIMessage,
} from "ai";
import { requireProjectAccess } from "@/lib/project-access";
import { getOrCreatePersistentSandbox } from "@/lib/vercel-sandbox";
import { createTranslator, type BridgeEvent } from "@/lib/agent/claude-code/translator";
import { createCodexTranslator, type CodexBridgeEvent } from "@/lib/agent/codex/translator";
import { assistantMessageIdForTurn } from "@/lib/agent/turn-persistence";
import { getThread } from "@/lib/agent/threads";
import {
  createOpenCodeTranslator,
  type OpenCodeBridgeEvent,
} from "@/lib/agent/opencode/translator";
import { buildTailTurnScript } from "@/lib/agent/claude-code/bridge-control";
import {
  getTurnRecord,
  markTurnDead,
  markTurnEnded,
} from "@/lib/agent/claude-code/turn-registry";
import { enforce, identifierFor } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const blocked = await enforce(identifierFor(userId, req), "pollHeavy");
  if (blocked) return blocked;

  const projectId = req.nextUrl.searchParams.get("projectId");
  const threadId = req.nextUrl.searchParams.get("threadId");
  if (!projectId || !threadId) {
    return NextResponse.json({ ok: false, error: "projectId and threadId required" }, { status: 400 });
  }

  const access = await requireProjectAccess(projectId, userId);
  if (!access) {
    return NextResponse.json({ ok: false, error: "Project not found" }, { status: 404 });
  }

  if (!(await getThread(projectId, threadId))) {
    return NextResponse.json({ ok: false, error: "Thread not found" }, { status: 404 });
  }

  const record = await getTurnRecord(projectId, threadId);
  if (!record || record.dead) {
    // Nothing to resume — the AI SDK treats 204 as "no stream", and the
    // client falls back to its auto-continue path.
    return new Response(null, { status: 204 });
  }
  // Optional turn pin: the client validated a specific record via turn-status
  // before resuming; if a NEW turn replaced it in the window between those
  // two requests, replaying the new turn's file against the old turn's
  // transcript would be wrong — 204 instead and let the client re-evaluate.
  const expectedTurnId = req.nextUrl.searchParams.get("turnId");
  if (expectedTurnId && expectedTurnId !== record.turnId) {
    return new Response(null, { status: 204 });
  }
  const { turnId, eventFile } = record;

  let sandbox: Awaited<ReturnType<typeof getOrCreatePersistentSandbox>>;
  try {
    sandbox = await getOrCreatePersistentSandbox(projectId);
  } catch {
    // Sandbox gone (expired/slept and failed to resume) → so is the bridge.
    await markTurnDead(projectId, threadId, turnId).catch(() => {});
    return new Response(null, { status: 204 });
  }

  // Replay-from-zero + follow. GNU `tail --pid` exits when the bridge does;
  // if the bridge is already gone this degrades to a one-shot cat.
  const cmd = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", buildTailTurnScript(threadId, eventFile)],
  });

  const stream = createUIMessageStream<UIMessage>({
    execute: async ({ writer }) => {
      // Same push/end surface on both translators; the event unions differ,
      // so each cast matches the backend that wrote the file.
      const isOpenCode = record.backend === "opencode";
      const isCodex = record.backend === "codex";
      // Same message id as the original POST stream and the server-side
      // persistence, so the replay rebuilds the SAME assistant message.
      const messageId = assistantMessageIdForTurn(turnId);
      const translator = isCodex
        ? createCodexTranslator(writer, { messageId })
        : isOpenCode
          ? createOpenCodeTranslator(writer, { messageId })
          : createTranslator(writer, { messageId });
      let buffer = "";
      let sawEndTurn = false;
      // The tail ran to its end, which only happens once the bridge has
      // exited: the turn is over, whatever its last event was.
      let bridgeExited = false;

      try {
        for await (const log of cmd.logs()) {
          if (log.stream !== "stdout") continue;
          buffer += log.data;
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            let event: BridgeEvent | OpenCodeBridgeEvent | CodexBridgeEvent;
            try {
              event = JSON.parse(line) as BridgeEvent | OpenCodeBridgeEvent | CodexBridgeEvent;
            } catch {
              // A torn final line (bridge killed mid-append) is expected on
              // crashed turns — skip silently rather than alarming the UI.
              continue;
            }
            (translator.push as (e: BridgeEvent | OpenCodeBridgeEvent | CodexBridgeEvent) => void)(event);
            if (event.type === "end_turn") {
              sawEndTurn = true;
              break;
            }
            if (event.type === "error") {
              // Bridge exited with an error — the turn is over.
              break;
            }
          }
          if (sawEndTurn) break;
        }

        // The tail ended: either we saw a terminal event, or the bridge died
        // mid-turn (tail --pid exited without end_turn). Record which, so the
        // client's next recovery pass knows whether to reattach again or fall
        // back to an auto-continue. NOTE: this code simply never runs when
        // THIS route is the thing that died — that's the correct outcome (the
        // turn may still be alive; the record must stay reattachable).
        bridgeExited = true;
        if (sawEndTurn) {
          await markTurnEnded(projectId, threadId, turnId).catch(() => {});
        } else {
          await markTurnDead(projectId, threadId, turnId).catch(() => {});
        }
      } finally {
        // A turn that is over leaves nothing open; a viewer that merely
        // disconnected must not mark a still-running turn's tools as stopped.
        translator.end({ turnOver: bridgeExited });
      }
    },
    onError: (err) => (err instanceof Error ? err.message : String(err)),
  });

  return createUIMessageStreamResponse({ stream });
}
