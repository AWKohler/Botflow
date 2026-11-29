/**
 * The Codex agent's generated bridge, its translator's mapping of Codex items
 * onto work items, and its failure classification. The recorded turns are
 * replayed in src/lib/agent/replay-fixtures.test.ts.
 */
import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createUIMessageStream, readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import { CODEX_BRIDGE_SOURCE } from "./bridge-script";
import { codexCommandText, codexPatchText, createCodexTranslator, type CodexBridgeEvent } from "./translator";
import { failureFromCodexError } from "../failures";
import { capabilitiesFor } from "../capabilities";
import { FAILURE_PART, STATUS_PART, WORK_PART, type AgentStatus } from "../stream-parts";
import type { AgentFailure } from "../failures";
import type { WorkItem } from "../work-items";

test("the bridge script parses as valid ESM", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "botflow-codex-bridge-"));
  const file = path.join(dir, "codex-bridge.mjs");
  writeFileSync(file, CODEX_BRIDGE_SOURCE, "utf-8");
  expect(() => execFileSync(process.execPath, ["--check", file], { encoding: "utf-8" })).not.toThrow();
});

test("the bridge never writes the proxy token anywhere but the child's environment", () => {
  // The token reaches Codex as BOTFLOW_LLM_TOKEN (env_key), never in a -c override.
  expect(CODEX_BRIDGE_SOURCE).toContain('env_key=" + tomlString("BOTFLOW_LLM_TOKEN")');
  expect(CODEX_BRIDGE_SOURCE).toContain("BOTFLOW_LLM_TOKEN: provider.token");
  expect(CODEX_BRIDGE_SOURCE).not.toMatch(/experimental_bearer_token/);
});

test("Codex declares the capabilities its bridge implements", () => {
  expect(capabilitiesFor("codex")).toMatchObject({ label: "Codex", streamsText: true, steering: true, conversationRewind: "summary" });
});

async function translate(events: CodexBridgeEvent[]) {
  const chunks: UIMessageChunk[] = [];
  const stream = createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      const tee = { ...writer, write: (c: UIMessageChunk) => { chunks.push(c); writer.write(c); } } as typeof writer;
      const t = createCodexTranslator(tee, { messageId: "m1" });
      for (const e of events) t.push(e);
      t.end();
    },
  });
  let message: UIMessage | null = null;
  for await (const m of readUIMessageStream<UIMessage>({ stream })) message = m;
  const items = (message?.parts ?? []).filter((p) => p.type === WORK_PART).map((p) => (p as { data: { item: WorkItem } }).data.item);
  return { chunks, message, items };
}

const ev = (method: string, params: Record<string, unknown>): CodexBridgeEvent => ({ type: "codex_event", method, params });

describe("translator", () => {
  test("a failed command (non-zero exit) is a failed work item with its output", async () => {
    const item = { type: "commandExecution", id: "c1", command: "/bin/bash -lc 'npm test'", commandActions: [{ command: "npm test" }] };
    const { items } = await translate([
      ev("item/started", { item: { ...item, status: "inProgress" } }),
      ev("item/commandExecution/outputDelta", { itemId: "c1", delta: "1 failing\n" }),
      ev("item/completed", { item: { ...item, status: "failed", aggregatedOutput: "1 failing\n", exitCode: 1 } }),
      { type: "end_turn" },
    ]);
    expect(items[0]).toMatchObject({ kind: "command", status: "failed", command: { command: "npm test", exitCode: 1, output: "1 failing\n" } });
  });

  test("Botflow's MCP tools keep their short names; other servers keep theirs", async () => {
    const { items } = await translate([
      ev("item/started", { item: { type: "mcpToolCall", id: "t1", server: "botflow", tool: "convex_deploy", arguments: {} } }),
      ev("item/completed", { item: { type: "mcpToolCall", id: "t1", server: "botflow", tool: "convex_deploy", status: "completed", result: { content: [{ type: "text", text: "Deployed." }] } } }),
      ev("item/started", { item: { type: "mcpToolCall", id: "t2", server: "docs", tool: "search", arguments: { q: "x" } } }),
      ev("item/completed", { item: { type: "mcpToolCall", id: "t2", server: "docs", tool: "search", status: "failed", error: { message: "offline" } } }),
      { type: "end_turn" },
    ]);
    expect(items[0]).toMatchObject({ kind: "host_tool", tool: "convex_deploy", status: "done", result: "Deployed." });
    expect(items[1]).toMatchObject({ tool: "mcp__docs__search", status: "failed", error: "offline" });
  });

  test("a plan update becomes a todo list", async () => {
    const { items } = await translate([
      ev("turn/plan/updated", { turnId: "turn1", plan: [{ step: "Read", status: "completed" }, { step: "Edit", status: "inProgress" }] }),
      { type: "end_turn" },
    ]);
    expect(items[0]).toMatchObject({ kind: "todo_list", status: "done" });
  });

  test("a retry notice shows as retrying; the turn's failure is classified from Codex's code", async () => {
    const { chunks, message } = await translate([
      ev("error", { willRetry: true, error: { message: "overloaded", codexErrorInfo: "serverOverloaded" } }),
      {
        type: "error",
        error: "You've hit your usage limit.",
        info: {
          message: "You've hit your usage limit.",
          codexErrorInfo: "usageLimitExceeded",
          rateLimits: { primary: { usedPercent: 100, resetsAt: 1_900_000_000 }, secondary: { usedPercent: 40, resetsAt: 1_900_500_000 } },
        },
      },
    ]);
    const status = chunks.filter((c) => c.type === STATUS_PART).map((c) => (c as unknown as { data: AgentStatus }).data);
    expect(status.some((s) => s.state === "retrying")).toBe(true);
    const failure = (message?.parts.find((p) => p.type === FAILURE_PART) as { data: { failure: AgentFailure } } | undefined)?.data.failure;
    expect(failure).toMatchObject({ class: "usage_limit", resetAt: new Date(1_900_000_000 * 1000).toISOString() });
  });

  test("text that arrives whole (no deltas) is still shown", async () => {
    const { message } = await translate([
      ev("item/completed", { item: { type: "agentMessage", id: "a1", text: "Done." } }),
      { type: "end_turn" },
    ]);
    expect(message?.parts.find((p) => p.type === "text")).toMatchObject({ text: "Done." });
  });
});

describe("helpers", () => {
  test.each([
    [{ command: "/bin/bash -lc 'ls -la'" }, "ls -la"],
    [{ command: '/bin/zsh -lc "rg -n foo"' }, "rg -n foo"],
    [{ command: "/bin/bash -lc 'a && b'", commandActions: [{ command: "a && b" }] }, "a && b"],
    [{ command: "python3 x.py" }, "python3 x.py"],
  ])("codexCommandText(%j)", (item, expected) => {
    expect(codexCommandText(item)).toBe(expected);
  });

  test("codexPatchText turns Codex's changes into an apply_patch body", () => {
    expect(
      codexPatchText([
        { path: "/vercel/sandbox/a.ts", kind: { type: "update" }, diff: "@@ -1 +1 @@\n-a\n+b\n" },
        { path: "/vercel/sandbox/new.ts", kind: { type: "add" }, diff: "+x\n" },
      ]),
    ).toBe("*** Begin Patch\n*** Update File: /vercel/sandbox/a.ts\n@@ -1 +1 @@\n-a\n+b\n*** Add File: /vercel/sandbox/new.ts\n+x\n*** End Patch");
  });
});

describe("failureFromCodexError", () => {
  test.each([
    ["unauthorized", "auth"],
    ["contextWindowExceeded", "context_overflow"],
    ["rateLimitExceeded", "rate_limit"],
  ])("%s → %s", (code, cls) => {
    expect(failureFromCodexError({ message: "x", codexErrorInfo: code }, { billing: "chatgpt-plan" }).class).toBe(cls);
  });

  test("an HTTP status inside an object code is used", () => {
    const f = failureFromCodexError({ message: "bad gateway", codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 502 } } });
    expect(f.retryable).toBe(true);
  });

  test("a usage limit says it is the ChatGPT plan", () => {
    const f = failureFromCodexError({ message: "limit", codexErrorInfo: "usageLimitExceeded" }, { billing: "chatgpt-plan" });
    expect(f.class).toBe("usage_limit");
    expect(f.message).toMatch(/ChatGPT plan/);
  });
});

describe("install", () => {
  test("builds aside and renames into a per-version directory, never deleting one in use", async () => {
    const { buildCodexInstallScript, CODEX_VERSION } = await import("./setup");
    const script = buildCodexInstallScript({
      dir: "/h/.botflow/codex",
      installDir: `/h/.botflow/codex/v-${CODEX_VERSION}-mcp1.29.0`,
      binPath: `/h/.botflow/codex/v-${CODEX_VERSION}-mcp1.29.0/node_modules/.bin/codex`,
      codexHome: "/h/.botflow/codex/home",
    });
    expect(script).toContain(`@openai/codex@${CODEX_VERSION}`);
    expect(script).toContain('tmp=/h/.botflow/codex/.install-$$');
    expect(script).toContain(`mv -T "$tmp" /h/.botflow/codex/v-${CODEX_VERSION}-mcp1.29.0`);
    // Only its own temporary directory is ever removed.
    expect(new Set(script.match(/rm -rf [^ ']+/g))).toEqual(new Set(['rm -rf "$tmp"']));
    expect(script).toContain(`trap 'rm -rf "$tmp"' EXIT`);
  });
});

describe("legacy OpenCode sign-in cleanup", () => {
  async function runWith(content: string | null) {
    const { createLocalSandbox } = await import("@/test/local-sandbox");
    const fs = await import("node:fs");
    const local = createLocalSandbox();
    const authDir = path.join(local.root, ".local", "share", "opencode");
    fs.mkdirSync(authDir, { recursive: true });
    if (content !== null) fs.writeFileSync(path.join(authDir, "auth.json"), content);
    const { vi } = await import("vitest");
    vi.resetModules();
    vi.doMock("@/lib/vercel-sandbox", () => ({ getOrCreatePersistentSandbox: async () => local.sandbox }));
    const { removeLegacyOpenCodeCodexAuth } = await import("../opencode/setup");
    try {
      const result = await removeLegacyOpenCodeCodexAuth("p1").catch((e: Error) => `error: ${e.message.slice(0, 40)}`);
      const after = content === null ? null : fs.readFileSync(path.join(authDir, "auth.json"), "utf8");
      return { result, after };
    } finally {
      vi.doUnmock("@/lib/vercel-sandbox");
      local.cleanup();
    }
  }

  test("removes only the ChatGPT entry", async () => {
    const { result, after } = await runWith(JSON.stringify({ openai: { type: "oauth", access: "A" }, xai: { type: "api", key: "bfap_x" } }));
    expect(result).toBe("removed");
    expect(JSON.parse(after!)).toEqual({ xai: { type: "api", key: "bfap_x" } });
  });

  test.each([
    ["no file", null],
    ["no ChatGPT entry", JSON.stringify({ xai: { type: "api", key: "bfap_x" } })],
    ["an empty file", ""],
    ["a corrupt file without a sign-in", "{not json"],
  ])("%s → absent", async (_label, content) => {
    expect((await runWith(content)).result).toBe("absent");
  });

  test("a corrupt file that may hold a sign-in is an error (tried again later)", async () => {
    expect((await runWith('{"openai":{"type":"oauth"')).result).toMatch(/^error/);
  });
});
