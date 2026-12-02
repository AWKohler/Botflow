/**
 * Replays recorded turns through the real translators and checks the
 * assembled message.
 *
 * The `*.ndjson` fixtures are event files written by the real bridges during
 * real turns (Claude Agent SDK 0.3.290 / Claude Code 2.1.290, and OpenCode
 * 1.19.0), scrubbed with scripts/agent-fixture.ts. They are the evidence for
 * how each agent's protocol actually behaves; the synthetic events cover
 * failure states no agent can be made to produce on demand.
 */
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createUIMessageStream, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import type { AgentBackend } from "./backend-resolution";
import type { AgentFailure } from "./failures";
import { isTerminalEvent, parseEventLines, replayEvents, translatorFor } from "./replay";
import { FAILURE_PART, PROGRESS_PART, STATUS_PART, STEER_PART, TURN_PART, WORK_PART, type AgentStatus, type TurnPartData } from "./stream-parts";
import { groupWorkItems, type WorkItem } from "./work-items";
import {
  claudeRichTurn,
  claudeStoppedMidCommand,
  claudeUsageLimit,
  openCodeOverloaded,
  toNdjson,
} from "./__fixtures__/synthetic";

const fixture = (name: string) => readFileSync(path.join(__dirname, "__fixtures__", `${name}.ndjson`), "utf8");

function items(message: UIMessage | null): WorkItem[] {
  return (message?.parts ?? [])
    .filter((p) => p.type === WORK_PART)
    .map((p) => (p as { data: { item: WorkItem } }).data.item);
}
function part<T>(message: UIMessage | null, type: string): T | undefined {
  return (message?.parts.find((p) => p.type === type) as { data?: T } | undefined)?.data;
}
function count(chunks: UIMessageChunk[], type: string): number {
  return chunks.filter((c) => c.type === type).length;
}
function statuses(chunks: UIMessageChunk[]): AgentStatus[] {
  return chunks.filter((c) => c.type === STATUS_PART).map((c) => (c as unknown as { data: AgentStatus }).data);
}
/** Every tool part reached a final state. */
function openTools(message: UIMessage | null): string[] {
  return (message?.parts ?? [])
    .filter((p) => p.type.startsWith("tool-"))
    .filter((p) => !["output-available", "output-error"].includes((p as { state: string }).state))
    .map((p) => p.type);
}

describe("recorded Claude Code turn (edit, read, run)", () => {
  test("text streams, each step becomes a work item, and the turn is summarized", async () => {
    const { chunks, message } = await replayEvents(fixture("claude-code-edit-and-run"), "claude-code", "t1");

    // The final answer arrived in several deltas, not one block.
    expect(count(chunks, "text-delta")).toBeGreaterThan(1);
    expect(count(chunks, "start")).toBe(1);
    expect(count(chunks, "finish")).toBe(1);
    expect(openTools(message)).toEqual([]);

    const work = items(message);
    expect(work.map((i) => [i.kind, i.status, i.title, i.detail])).toEqual([
      ["file_change", "done", "Write", "notes.txt"],
      ["read", "done", "Read", "notes.txt"],
      ["file_change", "done", "Edit", "notes.txt"],
      ["command", "done", "Run command", expect.any(String)],
    ]);
    // The write knew the file was new; the edit carries the agent's own diff.
    expect(work[0].files?.[0]).toMatchObject({ operation: "create", additions: 2, deletions: 0 });
    expect(work[2].files?.[0]).toMatchObject({ operation: "edit", additions: 1, deletions: 1 });
    expect(work[2].files?.[0].diff).toContain("-beta");
    expect(work[2].files?.[0].diff).toContain("+gamma");
    // A file's contents are not copied into the saved message.
    expect(work[1].result).toBeUndefined();
    expect(work[3].command?.output).toContain("notes.txt");

    const turn = part<TurnPartData>(message, TURN_PART);
    expect(turn).toMatchObject({ checkpoint: true, files: [{ path: "notes.txt", status: "added", additions: 2, deletions: 0 }] });
    expect(turn?.sessionHead).toMatch(/^[0-9a-f-]{36}$/);

    // Startup steps were reported, then cleared by the first output.
    expect(statuses(chunks).map((s) => (s.state === "starting" ? s.phase : s.state))).toEqual(["session", "model", "working"]);
  });
});

describe("recorded Claude Code turn with a message sent into it", () => {
  test("the steer appears where the agent read it, between the steps", async () => {
    const { message } = await replayEvents(fixture("claude-code-steer"), "claude-code", "t2");
    const order = (message?.parts ?? [])
      .filter((p) => p.type === STEER_PART || p.type === WORK_PART)
      .map((p) => (p.type === STEER_PART ? "steer" : (p as { data: { item: WorkItem } }).data.item.detail));
    // The command was running when the steer arrived; both files came after.
    expect(order).toEqual([expect.stringMatching(/sleep/i), "steer", "a.txt", "b.txt"]);
    expect(part<{ text: string }>(message, STEER_PART)?.text).toBe("Also create b.txt containing the word two.");
  });
});

describe("recorded OpenCode turn (edit, read, run, steer)", () => {
  test("reasoning and text stream from part deltas; steps match Claude Code's shape", async () => {
    const { chunks, message } = await replayEvents(fixture("opencode-edit-run-steer"), "opencode", "t3");

    // OpenCode 1.19 sends text as `message.part.delta`; without reading
    // those, each block would appear only when it finished.
    expect(count(chunks, "reasoning-delta")).toBeGreaterThan(50);
    expect(openTools(message)).toEqual([]);

    const work = items(message);
    expect(work.map((i) => [i.kind, i.status, i.tool])).toEqual([
      ["file_change", "done", "write"],
      ["read", "done", "read"],
      ["file_change", "done", "write"],
      ["file_change", "done", "edit"],
      ["command", "done", "bash"],
    ]);
    expect(work[0].files?.[0]).toMatchObject({ path: "notes.txt", operation: "create", additions: 2 });
    expect(work[3].files?.[0]).toMatchObject({ path: "notes.txt", additions: 1, deletions: 1 });
    expect(work[4].command).toMatchObject({ command: "sleep 5 && ls -la", exitCode: 0 });

    expect(part<{ text: string }>(message, STEER_PART)?.text).toContain("b.txt");
    expect(part<TurnPartData>(message, TURN_PART)?.files.map((f) => f.path).sort()).toEqual(["b.txt", "notes.txt"]);
  });
});

describe("a long Claude Code turn", () => {
  test("lookups fold into one row, the subagent's steps nest, a failed command is failed", async () => {
    const { chunks, message } = await replayEvents(toNdjson(claudeRichTurn()), "claude-code", "t4");
    const work = items(message);

    const grouped = groupWorkItems(work);
    const group = grouped.find((g) => g.kind === "group");
    expect(group && "items" in group ? group.items.map((i) => i.tool) : []).toEqual(["glob", "read", "grep", "read"]);

    const subagentPart = message?.parts.find((p) => p.type === "data-claude-code-subagent") as
      | { data: { parentToolUseId: string; steps: Array<{ kind: string; item?: WorkItem }> } }
      | undefined;
    expect(subagentPart?.data.parentToolUseId).toBe("toolu_agent");
    expect(subagentPart?.data.steps.map((s) => s.kind)).toEqual(["tool", "text"]);
    expect(subagentPart?.data.steps[0].item).toMatchObject({ kind: "search", status: "done" });
    expect(work.find((i) => i.id === "toolu_agent")).toMatchObject({ kind: "subagent", title: "Run subtask" });

    // The plan's latest state.
    const plans = work.filter((i) => i.kind === "todo_list");
    expect(plans[plans.length - 1].todos?.every((t) => t.status === "completed")).toBe(true);

    const edit = work.find((i) => i.id === "toolu_edit")!;
    expect(edit.files?.[0]).toMatchObject({ path: "src/components/Header.tsx", additions: 7, deletions: 1 });
    expect(work.find((i) => i.id === "toolu_write")?.files?.[0].operation).toBe("create");

    const failed = work.find((i) => i.id === "toolu_tsc")!;
    expect(failed.status).toBe("failed");
    // What a failed command printed is its output, shown once.
    expect(failed.command?.output).toContain("TS2304");
    expect(failed.error).toBeUndefined();

    // The agent's own retry was reported, with its attempt and delay.
    expect(statuses(chunks)).toContainEqual({
      state: "retrying",
      retry: { attempt: 1, maxAttempts: 10, delayMs: 4000, reason: "the model is overloaded" },
    });
    // No failure: the turn recovered and finished.
    expect(part(message, FAILURE_PART)).toBeUndefined();
  });

  test("a turn recorded before text was streamed still renders its text", async () => {
    // Older bridges wrote only complete assistant messages.
    const events = claudeRichTurn().filter((e) => e.type !== "text_delta" && e.type !== "tool_start");
    const { message } = await replayEvents(toNdjson(events), "claude-code", "t5");
    const text = message?.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text);
    expect(text).toEqual(["I'll find the header and add the toggle.", "The header now has a dark-mode toggle, and the type check passes."]);
  });
});

describe("failures are classified from the agent's own signals", () => {
  test("a Claude plan limit carries its reset time", async () => {
    const reset = new Date("2030-01-01T15:00:00.000Z");
    const { chunks, message } = await replayEvents(toNdjson(claudeUsageLimit(reset)), "claude-code", "t6");
    const failure = part<{ failure: AgentFailure }>(message, FAILURE_PART)?.failure;
    expect(failure).toMatchObject({ class: "usage_limit", code: "five_hour", retryable: true, resetAt: reset.toISOString() });
    expect(failure?.message).toContain("Claude plan");
    // Older clients show the error chunk verbatim: it is the plain sentence.
    const error = chunks.find((c) => c.type === "error") as { errorText: string };
    expect(error.errorText).toBe(failure?.message);
  });

  test("an overloaded provider is the provider's problem, and is retryable", async () => {
    const { chunks, message } = await replayEvents(toNdjson(openCodeOverloaded(new Date())), "opencode", "t7");
    const failure = part<{ failure: AgentFailure }>(message, FAILURE_PART)?.failure;
    expect(failure).toMatchObject({ class: "provider_unavailable", code: "api_error_529", retryable: true });
    expect(failure?.message).toContain("OpenAI is temporarily unavailable");
    expect(statuses(chunks).some((s) => s.state === "retrying" && s.retry.attempt === 2)).toBe(true);
    // The running command's output was reported live, and a non-zero exit is a failure.
    expect(count(chunks, PROGRESS_PART)).toBe(1);
    expect(items(message)[0]).toMatchObject({ kind: "command", status: "failed", command: { exitCode: 1 } });
  });
});

describe("nothing is left open when a turn ends", () => {
  test("a command still running when the turn was stopped is closed as interrupted", async () => {
    const { chunks, message } = await replayEvents(toNdjson(claudeStoppedMidCommand()), "claude-code", "t8");
    expect(openTools(message)).toEqual([]);
    expect(items(message)[0]).toMatchObject({ kind: "command", status: "interrupted" });
    // Stopping is not a failure: no banner, no error for older clients.
    expect(part(message, FAILURE_PART)).toBeUndefined();
    expect(count(chunks, "error")).toBe(0);
    // The checkpoint taken before the stop still makes the turn undoable.
    expect(part<TurnPartData>(message, TURN_PART)?.checkpoint).toBe(true);
  });

  async function partial(backend: AgentBackend, events: Array<{ type: string }>, turnOver: boolean) {
    const stream = createUIMessageStream<UIMessage>({
      execute: ({ writer }) => {
        const translator = translatorFor(backend, writer, "turn-x");
        for (const event of events) {
          if (isTerminalEvent(event)) break;
          translator.push(event as never);
        }
        translator.end({ turnOver });
      },
    });
    let message: UIMessage | null = null;
    for await (const snapshot of readUIMessageStream<UIMessage>({ stream })) message = snapshot;
    return message;
  }

  test("a viewer whose connection dropped does not mark a running turn's tools as stopped", async () => {
    // Everything up to (not including) the stop: the command is still running.
    const events = parseEventLines(toNdjson(claudeStoppedMidCommand())) as Array<{ type: string }>;
    const dropped = await partial("claude-code", events, false);
    expect(openTools(dropped)).toEqual(["tool-bash"]);
    expect(items(dropped)[0].status).toBe("running");
    // The same stream once the bridge is known to be gone.
    const over = await partial("claude-code", events, true);
    expect(openTools(over)).toEqual([]);
    expect(items(over)[0].status).toBe("interrupted");
  });
});

/*
 * Codex (codex-cli 0.172.0 `app-server`, recorded through a stand-in for the
 * LLM proxy): tools, steering and Stop.
 */
describe("recorded Codex turn (Botflow tool, search, patch)", () => {
  test("each step is a work item, the patch carries Codex's diff, and the turn is summarized", async () => {
    const { chunks, message } = await replayEvents(fixture("codex-tool-patch-run"), "codex", "t3");
    expect(count(chunks, "start")).toBe(1);
    expect(count(chunks, "finish")).toBe(1);
    expect(count(chunks, "text-delta")).toBeGreaterThan(1);
    expect(openTools(message)).toEqual([]);
    const work = items(message);
    expect(work.map((i) => i.kind)).toEqual(["host_tool", "command", "file_change"]);
    expect(work[0]).toMatchObject({ tool: "isDevServerRunning", status: "done" });
    expect(work[1].command).toMatchObject({ command: "rg -n -i world readme.md", exitCode: 0 });
    expect(work[2].files?.[0]).toMatchObject({ path: "readme.md", operation: "edit", additions: 1, deletions: 1 });
    expect(work[2].files?.[0].diff).toContain("+Botflow");
    expect(part<TurnPartData>(message, TURN_PART)).toMatchObject({ checkpoint: true, files: [{ path: "readme.md" }] });
  });
});

describe("recorded Codex turn (resumed, steered)", () => {
  test("the steer sits where Codex took it, between the two commands", async () => {
    const { message } = await replayEvents(fixture("codex-resume-steer"), "codex", "t2");
    const order = (message?.parts ?? [])
      .filter((p) => p.type === STEER_PART || p.type === WORK_PART)
      .map((p) => (p.type === STEER_PART ? "steer" : (p as { data: { item: WorkItem } }).data.item.command?.command));
    const steerAt = order.indexOf("steer");
    expect(steerAt).toBeGreaterThan(0);
    expect(order.slice(steerAt + 1)).toContain("echo three");
    expect(openTools(message)).toEqual([]);
  });
});

describe("recorded Codex turn (stopped mid-command)", () => {
  test("the running command is interrupted and the turn has no end-of-turn marker", async () => {
    const { chunks, message } = await replayEvents(fixture("codex-stopped"), "codex", "t4");
    const work = items(message);
    expect(work.at(-1)).toMatchObject({ kind: "command", status: "interrupted" });
    expect(chunks.some((c) => c.type === "tool-input-available" && (c as { toolName?: string }).toolName === "endTurn")).toBe(false);
    expect(part<AgentFailure>(message, FAILURE_PART)).toBeUndefined();
  });
});
