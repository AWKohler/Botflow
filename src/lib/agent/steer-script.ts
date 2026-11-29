/**
 * Steering inbox: JavaScript pasted into both bridge scripts.
 *
 * A "steer" is a message sent into a turn that is already running. The
 * server drops it as a file in the thread's steer directory (see
 * `sendSteer` in ./steer.ts); the bridge picks it up here and hands it to
 * the agent.
 *
 * The handshake that keeps a steer from being lost or delivered twice:
 *   - the bridge keeps a marker file (`open`) while it accepts steers and
 *     removes it when it stops;
 *   - the bridge takes a file by RENAMING it, which only one side can win;
 *   - after removing the marker the bridge scans once more, so a file that
 *     landed just before is still taken. Anything taken but never read by
 *     the agent is reported back (`steer_unsent`) and the server queues it
 *     as a normal message.
 *
 * The source is a raw string: plain JavaScript, no backticks, no
 * dollar-brace sequences.
 */
export const STEER_LIB_SOURCE = String.raw`
// ---------------------------------------------------------------------------
// Steering inbox (generated from src/lib/agent/steer-script.ts).
// ---------------------------------------------------------------------------
import * as steerFs from "node:fs";
import * as steerPath from "node:path";

const STEER_DIR = process.env.BOTFLOW_STEER_DIR || null;
const STEER_MARKER = STEER_DIR ? steerPath.join(STEER_DIR, "open") : null;
let steerTimer = null;

/** Take every waiting steer file. Returns the messages, oldest first. */
function steerTake() {
  if (!STEER_DIR) return [];
  let names;
  try {
    names = steerFs.readdirSync(STEER_DIR).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const taken = [];
  for (const name of names) {
    const file = steerPath.join(STEER_DIR, name);
    const claimed = file + ".claimed";
    try {
      steerFs.renameSync(file, claimed);
    } catch {
      continue; // the sender took it back
    }
    try {
      const message = JSON.parse(steerFs.readFileSync(claimed, "utf8"));
      if (message && typeof message.id === "string" && typeof message.text === "string" && message.text.length > 0) {
        taken.push({
          id: message.id,
          text: message.text,
          ...(typeof message.userId === "string" ? { userId: message.userId } : {}),
        });
      }
    } catch {}
    try { steerFs.unlinkSync(claimed); } catch {}
  }
  return taken;
}

/** Start accepting steers. Each one is passed to onSteer. */
function steerOpen(onSteer) {
  if (!STEER_DIR) return;
  try {
    steerFs.mkdirSync(STEER_DIR, { recursive: true });
    // Nothing from an earlier turn may leak into this one.
    for (const name of steerFs.readdirSync(STEER_DIR)) {
      try { steerFs.unlinkSync(steerPath.join(STEER_DIR, name)); } catch {}
    }
    steerFs.writeFileSync(STEER_MARKER, String(process.pid));
  } catch {
    return;
  }
  steerTimer = setInterval(() => {
    for (const message of steerTake()) {
      try { onSteer(message); } catch {}
    }
  }, 400);
  if (steerTimer.unref) steerTimer.unref();
}

/** Stop accepting steers. Returns any that arrived too late to deliver. */
function steerClose() {
  if (!STEER_DIR) return [];
  if (steerTimer) { clearInterval(steerTimer); steerTimer = null; }
  try { steerFs.unlinkSync(STEER_MARKER); } catch {}
  return steerTake();
}
`;
