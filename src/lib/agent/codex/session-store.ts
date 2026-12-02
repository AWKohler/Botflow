/**
 * The Codex thread id for each Botflow thread, so the thread's next turn
 * resumes the same Codex conversation (`thread/resume`). Same lifetime as the
 * OpenCode pointer: 7 days. The conversation itself lives in the sandbox,
 * under the Codex home (src/lib/agent/codex/setup.ts).
 */
import { redis } from "@/lib/redis";

const KEY_PREFIX = "codex:thread-session:";
const TTL_SECONDS = 60 * 60 * 24 * 7;

export async function getCodexSessionId(threadId: string): Promise<string | null> {
  const value = await redis.get<string>(`${KEY_PREFIX}${threadId}`);
  return value ?? null;
}

export async function setCodexSessionId(threadId: string, sessionId: string): Promise<void> {
  await redis.setex(`${KEY_PREFIX}${threadId}`, TTL_SECONDS, sessionId);
}

export async function clearCodexSessionId(threadId: string): Promise<void> {
  await redis.del(`${KEY_PREFIX}${threadId}`);
}
