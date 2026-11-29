/**
 * The one pending "undo" of a thread: what a rewind removed, so it can be
 * redone. Kept in Redis (no schema change) and dropped when the thread's
 * next turn starts, because a new turn makes the old future unreachable.
 */
import { sql } from "drizzle-orm";
import { chatMessages } from "@/db/schema";
import { redis } from "@/lib/redis";

/** SQL condition: the message has not been hidden by a rewind. */
export const notRolledBack = sql`(${chatMessages.content} -> 'rolledBack') is null`;

export interface UndoRecord {
  undoId: string;
  threadId: string;
  /** The turn that was undone (and every turn after it). */
  turnId: string;
  /** Who pressed undo. */
  userId: string;
  /** Epoch ms. */
  at: number;
  /** The undone prompt, shown beside the Redo action. */
  promptText: string;
  /** How many messages the rewind hid. */
  hidden: number;
  /** Session pointers as they were, restored on redo. */
  claudeSessionId: string | null;
  claudeResumeAt: string | null;
  openCodeSessionId: string | null;
  /** Absent on records written before Codex existed. */
  codexSessionId?: string | null;
}

const KEY_PREFIX = "agent:undo:";
const TTL_SECONDS = 60 * 60 * 24 * 7;

function parse(raw: string | UndoRecord | null | undefined): UndoRecord | null {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try {
    return JSON.parse(raw) as UndoRecord;
  } catch {
    return null;
  }
}

export async function getUndoRecord(threadId: string): Promise<UndoRecord | null> {
  return parse(await redis.get<string | UndoRecord>(`${KEY_PREFIX}${threadId}`));
}

export async function setUndoRecord(record: UndoRecord): Promise<void> {
  await redis.setex(`${KEY_PREFIX}${record.threadId}`, TTL_SECONDS, JSON.stringify(record));
}

export async function clearUndoRecord(threadId: string): Promise<void> {
  await redis.del(`${KEY_PREFIX}${threadId}`);
}
