/**
 * What a turn is doing BEFORE its stream exists.
 *
 * Starting a turn means waking the sandbox, sometimes installing the agent,
 * and launching it; only then is there a stream to report anything on. The
 * starters record each step here as it really happens, and the panel reads
 * it through the turn-status route while it waits. Once the stream starts,
 * the bridge and the agent report the later steps themselves.
 *
 * Best-effort: a missing or failed write only means the panel shows its
 * plain "Working…" line.
 */
import { redis } from "@/lib/redis";
import type { StartupPhase } from "./stream-parts";

const KEY_PREFIX = "agent:startup:";
// A step that has not moved on in three minutes is not worth showing.
const TTL_SECONDS = 180;

export async function noteStartupPhase(threadId: string, phase: StartupPhase): Promise<void> {
  try {
    await redis.setex(`${KEY_PREFIX}${threadId}`, TTL_SECONDS, phase);
  } catch {
    /* display only */
  }
}

export async function clearStartupPhase(threadId: string): Promise<void> {
  try {
    await redis.del(`${KEY_PREFIX}${threadId}`);
  } catch {
    /* display only */
  }
}

export async function getStartupPhase(threadId: string): Promise<StartupPhase | null> {
  try {
    const value = await redis.get<string>(`${KEY_PREFIX}${threadId}`);
    return value === "sandbox" || value === "installing" || value === "launching" ? value : null;
  } catch {
    return null;
  }
}
