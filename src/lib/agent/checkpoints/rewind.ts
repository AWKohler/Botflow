/**
 * Rewind a thread to before one of its turns, and redo that rewind.
 *
 * A rewind does three things, in an order that never leaves the project
 * half-changed:
 *
 *   1. Refuses unless it can finish: no agent may be running anywhere in the
 *      project (the files belong to all threads), and the turn must have a
 *      checkpoint. Nothing has been touched yet if it refuses.
 *   2. Restores the workspace's files to the checkpoint taken before the
 *      turn. The state it replaces is itself checkpointed, which is what a
 *      redo restores.
 *   3. Hides the turn's messages (and every later one) and points the
 *      agent's conversation at the same place: Claude Code resumes its
 *      session at the last kept turn; an agent that cannot do that starts a
 *      fresh session and is given the remaining conversation as text.
 *
 * Hidden messages stay in the database, flagged, until a new turn starts;
 * a redo simply unflags them.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { UIMessage } from "ai";
import { getDb } from "@/db";
import { chatMessages, chatSessions, type Project } from "@/db/schema";
import { getOrCreatePersistentSandbox } from "@/lib/vercel-sandbox";
import {
  clearClaudeCodeSessionId,
  getClaudeCodeResumeAt,
  getClaudeCodeSessionId,
  setClaudeCodeResumeAt,
  setClaudeCodeSessionId,
} from "../claude-code/session-store";
import { getTurnRecords, isTurnLive } from "../claude-code/turn-registry";
import { clearOpenCodeSessionId, getOpenCodeSessionId, setOpenCodeSessionId } from "../opencode/session-store";
import { clearCodexSessionId, getCodexSessionId, setCodexSessionId } from "../codex/session-store";
import { TURN_PART, type TurnPartData } from "../stream-parts";
import { ensureThreadSegment, type Thread } from "../threads";
import { CHECKPOINT_CLI_PATH, CHECKPOINT_CLI_SOURCE } from "./script";
import { clearUndoRecord, getUndoRecord, notRolledBack, setUndoRecord, type UndoRecord } from "./undo-store";

type Sandbox = Awaited<ReturnType<typeof getOrCreatePersistentSandbox>>;

export type RewindRefusal =
  /** An agent is running in this thread. */
  | "thread_busy"
  /** An agent is running in another thread of the project. */
  | "project_busy"
  /** The turn is not in this thread's current conversation. */
  | "turn_not_found"
  /** The turn was run before checkpoints existed, or its snapshot failed. */
  | "no_checkpoint"
  /** There is nothing to redo. */
  | "nothing_to_redo"
  /** The sandbox could not be reached or the restore failed. */
  | "restore_failed";

const REFUSAL_COPY: Record<RewindRefusal, string> = {
  thread_busy: "This chat's agent is still working. Stop it or wait for it to finish, then try again.",
  project_busy:
    "Another chat's agent is working in this project. Undo changes the project's files for every chat, so stop that agent or wait for it to finish first.",
  turn_not_found: "That turn is no longer part of this chat.",
  no_checkpoint: "This turn has no checkpoint, so its file changes can't be undone.",
  nothing_to_redo: "There is nothing to redo.",
  restore_failed: "The project's files couldn't be restored. Nothing was changed in the chat; try again.",
};

export type RewindResult =
  | {
      ok: true;
      undoId: string;
      /** The undone prompt, for the composer. */
      prompt: { text: string; parts: UIMessage["parts"] };
      hidden: number;
    }
  | { ok: false; reason: RewindRefusal; error: string };

export type RedoResult = { ok: true; restored: number } | { ok: false; reason: RewindRefusal; error: string };

function refuse(reason: RewindRefusal): { ok: false; reason: RewindRefusal; error: string } {
  return { ok: false, reason, error: REFUSAL_COPY[reason] };
}

/** Is any agent running in the project? Returns which kind blocks. */
async function busyReason(projectId: string, threadId: string): Promise<RewindRefusal | null> {
  const threads = await getDb()
    .select({ id: chatSessions.id })
    .from(chatSessions)
    .where(eq(chatSessions.projectId, projectId));
  const records = await getTurnRecords(projectId, threads.map((t) => t.id));
  if (isTurnLive(records.get(threadId))) return "thread_busy";
  for (const [id, record] of records) {
    if (id !== threadId && isTurnLive(record)) return "project_busy";
  }
  return null;
}

async function runCheckpointCli(sandbox: Sandbox, args: string[]): Promise<{ ok: boolean; error?: string } & Record<string, unknown>> {
  // The script is small; writing it every time keeps it current without a marker.
  await sandbox.runCommand({ cmd: "mkdir", args: ["-p", CHECKPOINT_CLI_PATH.slice(0, CHECKPOINT_CLI_PATH.lastIndexOf("/"))] });
  await sandbox.writeFiles([{ path: CHECKPOINT_CLI_PATH, content: Buffer.from(CHECKPOINT_CLI_SOURCE, "utf-8") }]);
  const cmd = await sandbox.runCommand({ cmd: "node", args: [CHECKPOINT_CLI_PATH, ...args], cwd: "/vercel/sandbox" });
  const out = (await cmd.stdout()).trim().split("\n").pop() ?? "";
  try {
    return JSON.parse(out) as { ok: boolean; error?: string };
  } catch {
    return { ok: false, error: "failed" };
  }
}

interface Row {
  id: string;
  messageId: string;
  role: string;
  content: unknown;
}

function partsOf(row: Row): UIMessage["parts"] {
  const content = row.content as { parts?: UIMessage["parts"] } | null;
  return Array.isArray(content?.parts) ? content.parts : [];
}

function textOf(parts: UIMessage["parts"]): string {
  return parts
    .filter((p): p is { type: "text"; text: string } => p.type === "text" && typeof (p as { text?: unknown }).text === "string")
    .map((p) => p.text)
    .join("\n");
}

/** The agent's session entry at the end of a kept turn, if that turn recorded one. */
function sessionHeadOf(row: Row | undefined): string | null {
  if (!row) return null;
  for (const part of partsOf(row)) {
    if (part.type === TURN_PART) {
      const head = (part as { data?: TurnPartData }).data?.sessionHead;
      if (head) return head;
    }
  }
  return null;
}

/** Whether a saved turn can be undone (it has a checkpoint). */
export function turnHasCheckpoint(message: Pick<UIMessage, "parts">): boolean {
  return message.parts.some(
    (p) => p.type === TURN_PART && (p as { data?: TurnPartData }).data?.checkpoint === true,
  );
}

export async function rewindThread(input: {
  project: Pick<Project, "id">;
  thread: Thread;
  turnId: string;
  userId: string;
}): Promise<RewindResult> {
  const { project, thread, turnId, userId } = input;
  if (!/^[a-z0-9]{4,32}$/.test(turnId)) return refuse("turn_not_found");

  const segmentId = await ensureThreadSegment(thread);
  const db = getDb();
  const rows = (await db
    .select({ id: chatMessages.id, messageId: chatMessages.messageId, role: chatMessages.role, content: chatMessages.content })
    .from(chatMessages)
    .where(and(eq(chatMessages.sessionId, thread.id), eq(chatMessages.segmentId, segmentId), notRolledBack))
    .orderBy(asc(chatMessages.createdAt))) as Row[];

  const turnIndex = rows.findIndex((r) => r.role === "assistant" && r.messageId === `turn-${turnId}`);
  if (turnIndex < 0) return refuse("turn_not_found");
  // The prompt that started the turn sits just before it.
  const promptRow = turnIndex > 0 && rows[turnIndex - 1].role === "user" ? rows[turnIndex - 1] : undefined;
  const cut = promptRow ? turnIndex - 1 : turnIndex;
  const kept = rows.slice(0, cut);
  const hidden = rows.slice(cut);

  const busy = await busyReason(project.id, thread.id);
  if (busy) return refuse(busy);

  // ── Files first: if this fails, the chat is untouched ────────────────────
  const undoId = randomUUID();
  let restored: Awaited<ReturnType<typeof runCheckpointCli>>;
  try {
    const sandbox = await getOrCreatePersistentSandbox(project.id);
    restored = await runCheckpointCli(sandbox, ["rewind", turnId, undoId]);
  } catch (err) {
    console.error("[rewind] sandbox restore failed:", err);
    return refuse("restore_failed");
  }
  if (!restored.ok) return refuse(restored.error === "no_checkpoint" ? "no_checkpoint" : "restore_failed");

  // ── Then the conversation ────────────────────────────────────────────────
  const at = Date.now();
  await db
    .update(chatMessages)
    .set({ content: sql`${chatMessages.content} || ${JSON.stringify({ rolledBack: { undoId, at } })}::jsonb` })
    .where(and(inArray(chatMessages.id, hidden.map((r) => r.id)), sql`jsonb_typeof(${chatMessages.content}) = 'object'`));

  const [claudeSessionId, claudeResumeAt, openCodeSessionId, codexSessionId] = await Promise.all([
    getClaudeCodeSessionId(thread.id).catch(() => null),
    getClaudeCodeResumeAt(thread.id).catch(() => null),
    getOpenCodeSessionId(thread.id).catch(() => null),
    getCodexSessionId(thread.id).catch(() => null),
  ]);
  const record: UndoRecord = {
    undoId,
    threadId: thread.id,
    turnId,
    userId,
    at,
    promptText: promptRow ? textOf(partsOf(promptRow)).slice(0, 2000) : "",
    hidden: hidden.length,
    claudeSessionId,
    claudeResumeAt,
    openCodeSessionId,
    codexSessionId,
  };
  await setUndoRecord(record);

  // Claude Code can resume its session at the last kept turn. When that
  // turn recorded no session entry (an older turn, or one another agent
  // ran), and for agents without that ability, the session is dropped: the
  // next turn starts fresh and is given the kept conversation as text.
  const lastKeptAssistant = [...kept].reverse().find((r) => r.role === "assistant");
  const head = sessionHeadOf(lastKeptAssistant);
  if (claudeSessionId && head) await setClaudeCodeResumeAt(thread.id, head).catch(() => {});
  else await clearClaudeCodeSessionId(thread.id).catch(() => {});
  await clearOpenCodeSessionId(thread.id).catch(() => {});
  await clearCodexSessionId(thread.id).catch(() => {});

  // An undone failure is no longer the thread's status.
  await db.update(chatSessions).set({ lastTurnError: null, updatedAt: new Date() }).where(eq(chatSessions.id, thread.id));

  return {
    ok: true,
    undoId,
    prompt: { text: record.promptText, parts: promptRow ? partsOf(promptRow) : [] },
    hidden: hidden.length,
  };
}

export async function redoRewind(input: { project: Pick<Project, "id">; thread: Thread }): Promise<RedoResult> {
  const { project, thread } = input;
  const record = await getUndoRecord(thread.id);
  if (!record) return refuse("nothing_to_redo");
  const busy = await busyReason(project.id, thread.id);
  if (busy) return refuse(busy);

  let restored: Awaited<ReturnType<typeof runCheckpointCli>>;
  try {
    const sandbox = await getOrCreatePersistentSandbox(project.id);
    restored = await runCheckpointCli(sandbox, ["redo", record.undoId]);
  } catch (err) {
    console.error("[rewind] sandbox redo failed:", err);
    return refuse("restore_failed");
  }
  if (!restored.ok) return refuse(restored.error === "no_checkpoint" ? "nothing_to_redo" : "restore_failed");

  const rows = await getDb()
    .update(chatMessages)
    .set({ content: sql`${chatMessages.content} - 'rolledBack'` })
    .where(
      and(
        eq(chatMessages.sessionId, thread.id),
        sql`${chatMessages.content} -> 'rolledBack' ->> 'undoId' = ${record.undoId}`,
      ),
    )
    .returning({ id: chatMessages.id });

  // Session pointers go back exactly as they were. The session id is written
  // first because writing it clears the resume point.
  if (record.claudeSessionId) await setClaudeCodeSessionId(thread.id, record.claudeSessionId).catch(() => {});
  else await clearClaudeCodeSessionId(thread.id).catch(() => {});
  await setClaudeCodeResumeAt(thread.id, record.claudeResumeAt).catch(() => {});
  if (record.openCodeSessionId) await setOpenCodeSessionId(thread.id, record.openCodeSessionId).catch(() => {});
  if (record.codexSessionId) await setCodexSessionId(thread.id, record.codexSessionId).catch(() => {});
  await clearUndoRecord(thread.id);

  return { ok: true, restored: rows.length };
}
