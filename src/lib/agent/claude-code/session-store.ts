/**
 * Persists the most recent Claude Code session ID per THREAD so we can pass
 * it back as `resume` on the thread's next turn. Sessions live for 7 days —
 * long enough for a user to come back to a project the following week without
 * losing context, short enough that abandoned sessions don't accumulate.
 *
 * Note: this is just the *pointer* to the session. The session contents
 * (transcript, tool history) live inside the sandbox at
 * `~/.claude/projects/...` and persist with the sandbox's filesystem.
 */
import { redis } from "@/lib/redis";

// Keyed by thread id (globally unique). The pre-threads per-project keys
// ("claude-code:session:<projectId>") are no longer read; a thread without a
// session pointer starts fresh with the prior-conversation preamble.
const KEY_PREFIX = "claude-code:thread-session:";
// After a rewind, the thread's next turn resumes the session at an earlier
// entry instead of at its end (the SDK's `resumeSessionAt`).
const RESUME_AT_PREFIX = "claude-code:thread-resume-at:";
const TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

export async function getClaudeCodeSessionId(threadId: string): Promise<string | null> {
  const value = await redis.get<string>(`${KEY_PREFIX}${threadId}`);
  return value ?? null;
}

export async function setClaudeCodeSessionId(
  threadId: string,
  sessionId: string,
): Promise<void> {
  await redis.setex(`${KEY_PREFIX}${threadId}`, TTL_SECONDS, sessionId);
  // The session reported back, so a pending resume point (set by a rewind)
  // has been used: later turns resume at the session's end again.
  await redis.del(`${RESUME_AT_PREFIX}${threadId}`);
}

export async function clearClaudeCodeSessionId(threadId: string): Promise<void> {
  await redis.del(`${KEY_PREFIX}${threadId}`);
}

/* ------------------------------ resume point ------------------------------ */

// The resume point is consumed by the next turn: once its session reports
// back (setClaudeCodeSessionId), it is cleared.
export async function getClaudeCodeResumeAt(threadId: string): Promise<string | null> {
  const value = await redis.get<string>(`${RESUME_AT_PREFIX}${threadId}`);
  return value ?? null;
}

export async function setClaudeCodeResumeAt(threadId: string, entryId: string | null): Promise<void> {
  if (!entryId) {
    await redis.del(`${RESUME_AT_PREFIX}${threadId}`);
    return;
  }
  await redis.setex(`${RESUME_AT_PREFIX}${threadId}`, TTL_SECONDS, entryId);
}
