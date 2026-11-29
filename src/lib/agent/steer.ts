/**
 * Steering: deliver a message into a thread's turn that is already running.
 *
 * The message is written as a file in the thread's steer directory inside
 * the sandbox; the bridge picks it up and hands it to the agent (see
 * ./steer-script.ts for the handshake). When the bridge is no longer
 * accepting steers, the caller queues the message as a normal one instead,
 * so nothing a person typed is ever dropped.
 */
import { randomUUID } from "node:crypto";
import type { getOrCreatePersistentSandbox } from "@/lib/vercel-sandbox";
import { threadSteerDir } from "./claude-code/bridge-control";

type Sandbox = Awaited<ReturnType<typeof getOrCreatePersistentSandbox>>;

export interface SteerMessage {
  id: string;
  text: string;
  userId: string;
}

/** Longest steer accepted. A longer message should be its own turn. */
export const MAX_STEER_CHARS = 20_000;

/**
 * The shell half of the handshake. `tmp` already holds the message.
 *   - no marker → the bridge is not accepting: remove the file, CLOSED.
 *   - marker present → publish the file under its final name.
 *   - marker gone right after → the bridge stopped while we wrote. If we can
 *     still remove our file the bridge never took it (CLOSED); if it is
 *     already gone the bridge took it and will deliver or report it (SENT).
 */
export function buildSendSteerScript(dir: string, tmpName: string, finalName: string): string {
  const tmp = `${dir}/${tmpName}`;
  const final = `${dir}/${finalName}`;
  const marker = `${dir}/open`;
  return [
    `if [ ! -f ${marker} ]; then rm -f ${tmp}; echo CLOSED; exit 0; fi`,
    `mv ${tmp} ${final} || { rm -f ${tmp}; echo CLOSED; exit 0; }`,
    `if [ -f ${marker} ]; then echo SENT; exit 0; fi`,
    `if rm ${final} 2>/dev/null; then echo CLOSED; else echo SENT; fi`,
  ].join("\n");
}

/**
 * Hand a message to the thread's running bridge. Returns "sent" when the
 * bridge has (or will take) it, "closed" when no bridge is accepting steers.
 */
export async function sendSteer(sandbox: Sandbox, threadId: string, message: SteerMessage): Promise<"sent" | "closed"> {
  const dir = threadSteerDir(threadId);
  // Names sort by time so several steers are read in the order they were sent.
  const stamp = `${Date.now().toString().padStart(15, "0")}-${randomUUID()}`;
  const tmpName = `.tmp-${stamp}`;
  await sandbox.runCommand({ cmd: "mkdir", args: ["-p", dir] });
  await sandbox.writeFiles([
    { path: `${dir}/${tmpName}`, content: Buffer.from(JSON.stringify(message), "utf-8") },
  ]);
  const result = await sandbox.runCommand({
    cmd: "sh",
    args: ["-c", buildSendSteerScript(dir, tmpName, `${stamp}.json`)],
  });
  const out = (await result.stdout()).trim();
  return out.split("\n").pop() === "SENT" ? "sent" : "closed";
}
