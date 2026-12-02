/**
 * Work with recorded agent turns ("fixtures").
 *
 * Every turn's bridge writes its raw events to an NDJSON file in the sandbox
 * (/tmp/botflow-cc/turn-<turnId>.ndjson). A copy of such a file, replayed
 * through the real translator, is the most faithful test there is of how a
 * turn renders: no hand-written protocol frames, no tokens spent.
 *
 *   node --import tsx scripts/agent-fixture.ts scrub <in.ndjson> <out.ndjson> <workspace-root>
 *       Make a recording safe to commit: rewrite the recording machine's
 *       paths to /vercel/sandbox and drop session metadata that names local
 *       tools, plugins or accounts.
 *
 *   node --import tsx scripts/agent-fixture.ts show <file.ndjson> <claude-code|opencode>
 *       Replay a recording through the translator and print the stream
 *       chunk counts and the assembled message parts.
 *
 * Fixtures live in src/lib/agent/__fixtures__ and are replayed by
 * src/lib/agent/replay-fixtures.test.ts and by the Replay backend
 * (src/lib/agent/replay.ts).
 */
import { readFileSync, writeFileSync } from "node:fs";
import { replayEvents } from "../src/lib/agent/replay";

function scrub(input: string, output: string, root: string) {
  const roots = [root, root.replace(/^\/private/, ""), root.replace(/^\//, ""), root.replace(/^\/private\//, "")]
    .filter((r, i, all) => r && all.indexOf(r) === i)
    .sort((a, b) => b.length - a.length);
  const out: string[] = [];
  for (const line of readFileSync(input, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let text = line;
    for (const r of roots) text = text.split(r).join(r.startsWith("/") ? "/vercel/sandbox" : "vercel/sandbox");
    const event = JSON.parse(text) as { type: string; message?: Record<string, unknown>; method?: string; params?: Record<string, unknown> };
    // Codex: thread/started names the recording machine's environment and
    // installation; the translator needs nothing from it.
    if (event.type === "codex_event" && event.method === "thread/started") {
      const thread = (event.params?.thread ?? {}) as Record<string, unknown>;
      event.params = { thread: { id: thread.id } };
    }
    const message = event.message;
    if (event.type === "sdk_message" && message) {
      // The init message lists the recording machine's tools, plugins,
      // skills and account details; the translator only needs that it happened.
      if (message.type === "system" && message.subtype === "init") {
        event.message = { type: "system", subtype: "init", session_id: message.session_id, model: message.model };
      }
      // Plan utilisation is the recorder's own; keep only what is classified.
      if (message.type === "rate_limit_event") {
        const info = (message.rate_limit_info ?? {}) as Record<string, unknown>;
        event.message = {
          type: "rate_limit_event",
          rate_limit_info: { status: info.status, rateLimitType: info.rateLimitType, resetsAt: info.resetsAt },
        };
      }
    }
    out.push(JSON.stringify(event));
  }
  writeFileSync(output, out.join("\n") + "\n");
  console.log(`wrote ${out.length} events to ${output}`);
}

async function show(file: string, backend: string) {
  if (backend !== "claude-code" && backend !== "opencode" && backend !== "codex") throw new Error("backend must be claude-code, opencode or codex");
  const { chunks, message } = await replayEvents(readFileSync(file, "utf8"), backend, "fixture");
  const counts: Record<string, number> = {};
  for (const chunk of chunks) counts[chunk.type] = (counts[chunk.type] ?? 0) + 1;
  console.log("chunks", JSON.stringify(counts));
  for (const part of message?.parts ?? []) {
    const p = part as Record<string, unknown>;
    if (p.type === "text" || p.type === "reasoning") console.log(p.type, JSON.stringify(String(p.text).slice(0, 160)));
    else if (String(p.type).startsWith("tool-")) console.log(p.type, p.state);
    else console.log(p.type, String(JSON.stringify(p.data)).slice(0, 600));
  }
}

const [command, a, b, c] = process.argv.slice(2);
if (command === "scrub" && a && b && c) scrub(a, b, c);
else if (command === "show" && a && b) void show(a, b);
else {
  console.error("usage: agent-fixture.ts scrub <in> <out> <workspace-root> | show <file> <claude-code|opencode>");
  process.exit(1);
}
