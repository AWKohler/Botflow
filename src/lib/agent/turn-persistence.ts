/**
 * Server-side persistence of in-sandbox agent turns.
 *
 * Threads keep running when nobody is watching them (the user switched to
 * another thread, or closed the tab), so the browser can't be the only thing
 * that saves the agent's reply. When a turn ends, the bridge calls
 * /api/internal/agent/turn-finished; that route reads the turn's NDJSON event
 * file from the sandbox and this module rebuilds the assistant message with
 * the SAME translator the live stream used, then upserts it.
 *
 * The message id is derived from the turn id, and every producer — the live
 * POST stream, a reattach replay, this module — uses it, so the browser's own
 * save and the server's save upsert one row instead of creating duplicates.
 */
import type { UIMessage } from "ai";
import { getDb } from "@/db";
import { chatMessages } from "@/db/schema";
import type { AgentFailure } from "./failures";
import { parseEventLines, replayEvents } from "./replay";
import { FAILURE_PART, type FailurePartData } from "./stream-parts";

export function assistantMessageIdForTurn(turnId: string): string {
  return `turn-${turnId}`;
}

/** A message sent into the turn that the agent never read. */
export interface UnsentSteer {
  id: string;
  text: string;
  userId?: string;
}

export interface AssembledTurn {
  message: UIMessage | null;
  sawEndTurn: boolean;
  /** The agent's session id (from `session_started`), for the resume pointer. */
  sessionId: string | null;
  /** Text of a bridge `error` event, if the turn ended in one. */
  errorText: string | null;
  /** Why the turn failed, classified (null when it did not, or was stopped). */
  failure: AgentFailure | null;
  /** Steers that arrived too late; the caller queues them as normal messages. */
  unsentSteers: UnsentSteer[];
}

/**
 * Rebuild a turn's assistant message from its raw NDJSON event lines. The
 * turn is over when this runs, so anything it left open (a tool call that
 * never returned) is closed as interrupted.
 */
export async function assembleTurnMessage(
  ndjson: string,
  backend: "claude-code" | "opencode" | "codex",
  turnId: string,
): Promise<AssembledTurn> {
  let sawEndTurn = false;
  let errorText: string | null = null;
  let sessionId: string | null = null;
  const unsentSteers: UnsentSteer[] = [];

  for (const event of parseEventLines(ndjson) as Array<{ type: string } & Record<string, unknown>>) {
    if (event.type === "session_started" && typeof event.sessionId === "string") sessionId = event.sessionId;
    if (event.type === "steer_unsent" && typeof event.id === "string" && typeof event.text === "string") {
      unsentSteers.push({
        id: event.id,
        text: event.text,
        ...(typeof event.userId === "string" ? { userId: event.userId } : {}),
      });
    }
    if (event.type === "end_turn") {
      sawEndTurn = true;
      break;
    }
    if (event.type === "error") {
      errorText = String(event.error ?? "Agent error");
      break;
    }
  }

  const { message } = await replayEvents(ndjson, backend, turnId);
  const failurePart = message?.parts.find((p) => p.type === FAILURE_PART) as { data?: FailurePartData } | undefined;
  return {
    message,
    sawEndTurn,
    sessionId,
    errorText,
    failure: failurePart?.data?.failure ?? null,
    unsentSteers,
  };
}

/** Upsert the assembled assistant message into the thread. */
export async function saveAssistantMessage(
  threadId: string,
  segmentId: string | null,
  message: UIMessage,
): Promise<void> {
  const content = { parts: message.parts };
  await getDb()
    .insert(chatMessages)
    .values({
      sessionId: threadId,
      messageId: message.id,
      role: "assistant",
      content,
      segmentId,
    })
    .onConflictDoUpdate({
      target: [chatMessages.sessionId, chatMessages.messageId],
      set: { content },
    });
}

/** Upsert the user message that started a turn, attributed to its author.
 *  The browser saves it too; same (thread, message id) row either way. */
export async function saveUserMessage(
  threadId: string,
  segmentId: string | null,
  message: UIMessage,
  userId: string,
): Promise<void> {
  const content = { parts: message.parts };
  await getDb()
    .insert(chatMessages)
    .values({
      sessionId: threadId,
      messageId: message.id,
      role: "user",
      content,
      segmentId,
      userId,
    })
    .onConflictDoUpdate({
      target: [chatMessages.sessionId, chatMessages.messageId],
      set: { content, userId },
    });
}
