import { readFileSync } from "node:fs";
import path from "node:path";
import { notFound } from "next/navigation";
import type { UIMessage } from "ai";
import type { AgentBackend } from "@/lib/agent/backend-resolution";
import { replayEvents } from "@/lib/agent/replay";
import {
  claudeRichTurn,
  claudeStoppedMidCommand,
  claudeUsageLimit,
  openCodeOverloaded,
  toNdjson,
} from "@/lib/agent/__fixtures__/synthetic";
import { AgentTimelineHarness, type HarnessTurn } from "./harness";

export const dynamic = "force-dynamic";

/**
 * Dev-only visual harness for the agent timeline: recorded and synthetic
 * turns replayed through the real translators and rendered with the real
 * components, with no sign-in, sandbox or model. 404s outside development.
 */
export default async function AgentTimelineDevPage() {
  if (process.env.NODE_ENV !== "development") notFound();

  const recorded = (name: string) =>
    readFileSync(path.join(process.cwd(), "src", "lib", "agent", "__fixtures__", `${name}.ndjson`), "utf8");
  const inAnHour = new Date(Date.now() + 60 * 60 * 1000);

  const sources: Array<{ title: string; prompt: string; backend: AgentBackend; ndjson: string }> = [
    { title: "Claude Code: a long turn (synthetic)", prompt: "Add a dark-mode toggle to the header.", backend: "claude-code", ndjson: toNdjson(claudeRichTurn()) },
    { title: "Claude Code: recorded turn", prompt: "Create notes.txt, read it, edit it, list the folder.", backend: "claude-code", ndjson: recorded("claude-code-edit-and-run") },
    { title: "Claude Code: recorded, with a message sent into the turn", prompt: "Sleep, then create a.txt.", backend: "claude-code", ndjson: recorded("claude-code-steer") },
    { title: "OpenCode: recorded turn", prompt: "Create notes.txt, read it, edit it, list the folder.", backend: "opencode", ndjson: recorded("opencode-edit-run-steer") },
    { title: "Claude plan limit (synthetic)", prompt: "Upgrade the dependencies.", backend: "claude-code", ndjson: toNdjson(claudeUsageLimit(inAnHour)) },
    { title: "Stopped mid-command (synthetic)", prompt: "Install the packages.", backend: "claude-code", ndjson: toNdjson(claudeStoppedMidCommand()) },
    { title: "Provider overloaded (synthetic)", prompt: "Run the build.", backend: "opencode", ndjson: toNdjson(openCodeOverloaded(new Date())) },
  ];

  const turns: HarnessTurn[] = [];
  for (const [i, source] of sources.entries()) {
    const { message } = await replayEvents(source.ndjson, source.backend, `harness${i}`);
    const user: UIMessage = { id: `user-${i}`, role: "user", parts: [{ type: "text", text: source.prompt }] };
    turns.push({ title: source.title, messages: message ? [user, message] : [user] });
  }

  return <AgentTimelineHarness turns={turns} resetAt={inAnHour.toISOString()} />;
}
