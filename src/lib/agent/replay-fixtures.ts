/**
 * The Replay backend's recordings (server only: reads files).
 *
 * A "replay turn" streams a recorded turn through the real translator at a
 * human pace. It needs no sandbox and no model, so the whole agent panel
 * (streaming text, work rows, diffs, the turn summary, failures) can be
 * exercised by UI work, screenshots and canaries for free.
 *
 * Off unless AGENT_REPLAY_ENABLED=1, and never on in production.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { AgentBackend } from "./backend-resolution";
import { parseEventLines } from "./replay";

const FIXTURE_DIR = path.join(process.cwd(), "src", "lib", "agent", "__fixtures__");

export function replayEnabled(): boolean {
  return process.env.AGENT_REPLAY_ENABLED === "1" && process.env.VERCEL_ENV !== "production";
}

export interface ReplayFixture {
  name: string;
  backend: AgentBackend;
  events: Array<{ type: string } & Record<string, unknown>>;
}

/** Fixture names, without the extension. The file name starts with its backend. */
export function listReplayFixtures(): string[] {
  try {
    return readdirSync(FIXTURE_DIR)
      .filter((f) => f.endsWith(".ndjson"))
      .map((f) => f.slice(0, -".ndjson".length))
      .sort();
  } catch {
    return [];
  }
}

export function loadReplayFixture(name: string): ReplayFixture | null {
  if (!/^[a-z0-9-]+$/.test(name) || !listReplayFixtures().includes(name)) return null;
  const events = parseEventLines(readFileSync(path.join(FIXTURE_DIR, `${name}.ndjson`), "utf8")) as ReplayFixture["events"];
  const backend: AgentBackend = name.startsWith("opencode") ? "opencode" : name.startsWith("codex") ? "codex" : "claude-code";
  return { name, backend, events };
}

/** `/replay claude-code-steer` → `claude-code-steer`; anything else → null. */
export function replayFixtureFromPrompt(prompt: string): string | null {
  const match = /^\s*\/replay(?:\s+([a-z0-9-]+))?\s*$/i.exec(prompt);
  if (!match) return null;
  return (match[1] ?? listReplayFixtures()[0] ?? "").toLowerCase() || null;
}

/**
 * Make a recording playable as a new turn: its summary is renamed to the new
 * turn and loses its checkpoint (there is nothing in a sandbox to undo), and
 * long text is split so it visibly streams.
 */
export function prepareReplayEvents(fixture: ReplayFixture, turnId: string): ReplayFixture["events"] {
  const out: ReplayFixture["events"] = [];
  for (const event of fixture.events) {
    if (event.type === "turn_summary") {
      const { sessionHead: _sessionHead, ...rest } = event;
      void _sessionHead;
      out.push({ ...rest, turnId, checkpoint: false });
      continue;
    }
    if (event.type === "text_delta" && typeof event.delta === "string" && event.delta.length > 24) {
      for (const piece of event.delta.match(/\s*\S+\s*/g) ?? [event.delta]) out.push({ ...event, delta: piece });
      continue;
    }
    out.push(event);
  }
  return out;
}

/** How long to wait before an event, so a replay reads like a live turn. */
export function replayDelayMs(event: { type: string }): number {
  switch (event.type) {
    case "text_delta":
      return 25;
    case "oc_event":
      return 8;
    case "sdk_message":
    case "tool_start":
      return 180;
    case "ready":
    case "session_started":
      return 400;
    default:
      return 20;
  }
}
