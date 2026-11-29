/**
 * Translator: NDJSON events from the Codex bridge → AI SDK UIMessageChunk
 * stream (same interface and discipline as the other translators; the
 * shared TurnEmitter owns start/finish and closing open work).
 *
 * Codex specifics (app-server protocol, codex-cli 0.172 — recorded in
 * src/lib/agent/__fixtures__/codex-*.ndjson):
 *  - Every unit of work is an item with an id, reported by `item/started`
 *    and `item/completed`; text, reasoning summaries and command output
 *    stream in between as per-item deltas.
 *  - Item types map onto work-item kinds: commandExecution → command,
 *    fileChange → file change (with Codex's own diffs), mcpToolCall →
 *    Botflow's tools (server "botflow") or another MCP server, webSearch →
 *    web. `turn/plan/updated` is the agent's todo list.
 *  - The user's own messages (the prompt and steers) come back as
 *    userMessage items; the bridge reports steers, the translator skips them.
 */
import type { UIMessageStreamWriter } from "ai";
import {
  failureFromCodexError,
  retryFromCodexError,
  type CodexErrorInfo,
} from "../failures";
import {
  TurnEmitter,
  type SharedBridgeEvent,
  type TranslatorEndOptions,
  type TranslatorOptions,
} from "../translator-core";

/* ----------------------------- bridge events ----------------------------- */

export interface CodexUsageBreakdown {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
}

export type CodexBridgeEvent =
  | SharedBridgeEvent
  | { type: "ready" }
  | { type: "session_started"; sessionId: string }
  | { type: "codex_event"; method: string; params?: CodexParams }
  | { type: "usage"; source: string; tokens: number; breakdown: CodexUsageBreakdown; contextWindow?: number }
  | { type: "end_turn"; aborted?: boolean }
  | { type: "steer_unsent"; id: string; text: string; userId?: string }
  | { type: "error"; error: string; info?: CodexErrorInfo };

/** The fields we read from app-server notifications. */
interface CodexParams {
  item?: CodexItem;
  itemId?: string;
  delta?: string;
  turnId?: string;
  willRetry?: boolean;
  error?: { message?: string; codexErrorInfo?: unknown };
  plan?: Array<{ step?: string; status?: string }>;
  [k: string]: unknown;
}

interface CodexItem {
  type?: string;
  id?: string;
  text?: string;
  summary?: string[];
  content?: string[];
  // commandExecution
  command?: string;
  commandActions?: Array<{ command?: string }>;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  status?: string;
  // fileChange
  changes?: Array<{ path?: string; kind?: { type?: string }; diff?: string }>;
  // mcpToolCall
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: Array<{ type?: string; text?: string }> } | null;
  error?: { message?: string } | null;
  // webSearch
  query?: string;
  action?: { query?: string } | null;
}

/* ------------------------------- helpers --------------------------------- */

/** The command the agent meant, without Codex's `/bin/sh -lc "…"` wrapper. */
export function codexCommandText(item: CodexItem): string {
  const actions = item.commandActions ?? [];
  if (actions.length === 1 && typeof actions[0]?.command === "string" && actions[0].command) return actions[0].command;
  const raw = item.command ?? "";
  const wrapped = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/.exec(raw.trim());
  return wrapped ? wrapped[2] : raw;
}

/** Codex's file changes as an apply_patch text, so the edit's files (and
 *  their diffs) are known from the start, the way OpenCode's patches are. */
export function codexPatchText(changes: CodexItem["changes"]): string {
  const lines = ["*** Begin Patch"];
  for (const change of changes ?? []) {
    if (!change?.path) continue;
    const kind = change.kind?.type === "add" ? "Add" : change.kind?.type === "delete" ? "Delete" : "Update";
    lines.push(`*** ${kind} File: ${change.path}`);
    if (change.diff) lines.push(...change.diff.replace(/\n$/, "").split("\n"));
  }
  lines.push("*** End Patch");
  return lines.join("\n");
}

function mcpText(item: CodexItem): string {
  const parts = item.result?.content ?? [];
  return parts
    .map((p) => (typeof p?.text === "string" ? p.text : ""))
    .filter(Boolean)
    .join("\n");
}

/** Botflow's tools render under their short names, like on the other agents. */
function mcpNames(item: CodexItem): { name: string; native: string } {
  const server = item.server ?? "mcp";
  const tool = item.tool ?? "tool";
  const native = `mcp__${server}__${tool}`;
  return { name: server === "botflow" ? tool : native, native };
}

/* ------------------------------- translator ------------------------------ */

export function createCodexTranslator(writer: UIMessageStreamWriter, options: TranslatorOptions = {}): {
  push: (event: CodexBridgeEvent) => void;
  end: (opts?: TranslatorEndOptions) => void;
} {
  const out = new TurnEmitter(writer, options);
  /** Text-like items already opened (streamed by deltas). */
  const openText = new Set<string>();
  /** Command output so far, per item (deltas). */
  const commandOutput = new Map<string, string>();
  let planUpdates = 0;

  function textDelta(id: string, kind: "text" | "reasoning", delta: string) {
    if (!id || !delta) return;
    if (!openText.has(id)) {
      openText.add(id);
      out.textStart(id, kind);
    }
    out.textDelta(id, delta);
  }

  function itemStarted(item: CodexItem) {
    const id = item.id;
    if (!id) return;
    switch (item.type) {
      case "commandExecution":
        out.toolInput(id, "shell", { command: codexCommandText(item) }, "shell");
        break;
      case "fileChange":
        out.toolInput(id, "apply_patch", { patchText: codexPatchText(item.changes) }, "apply_patch");
        break;
      case "mcpToolCall": {
        const { name, native } = mcpNames(item);
        out.toolInput(id, name, item.arguments ?? {}, native);
        break;
      }
      case "webSearch":
        out.toolInput(id, "websearch", { query: item.query ?? item.action?.query ?? "" }, "websearch");
        break;
      case "contextCompaction":
        out.compacting();
        break;
      // agentMessage / reasoning open on their first delta (or complete
      // whole); userMessage is the user's own input.
    }
  }

  function itemCompleted(item: CodexItem) {
    const id = item.id;
    if (!id) return;
    switch (item.type) {
      case "agentMessage": {
        if (openText.has(id)) out.textEnd(id);
        else if (item.text) out.textBlock(id, "text", item.text);
        openText.delete(id);
        break;
      }
      case "reasoning": {
        if (openText.has(id)) out.textEnd(id);
        else {
          const summary = (item.summary ?? []).join("\n\n").trim();
          if (summary) out.textBlock(id, "reasoning", summary);
        }
        openText.delete(id);
        break;
      }
      case "commandExecution": {
        if (!out.hasTool(id)) itemStarted(item);
        const output = item.aggregatedOutput ?? commandOutput.get(id) ?? "";
        commandOutput.delete(id);
        const native = { output, ...(typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}) };
        if (item.status === "declined") out.toolResult(id, { error: "The command was declined.", native });
        else out.toolResult(id, { output, native });
        break;
      }
      case "fileChange": {
        if (!out.hasTool(id)) itemStarted(item);
        if (item.status === "failed" || item.status === "declined") {
          out.toolResult(id, { error: item.status === "declined" ? "The edit was declined." : "The edit could not be applied." });
          break;
        }
        const files = (item.changes ?? []).map((c) => ({
          path: c.path ?? "",
          diff: c.diff ?? "",
          type: c.kind?.type === "add" ? "add" : c.kind?.type === "delete" ? "delete" : "update",
        }));
        out.toolResult(id, { output: "", native: { files } });
        break;
      }
      case "mcpToolCall": {
        if (!out.hasTool(id)) itemStarted(item);
        if (item.status === "failed" || item.error) out.toolResult(id, { error: item.error?.message || "The tool failed." });
        else out.toolResult(id, { output: mcpText(item) });
        break;
      }
      case "webSearch":
        if (!out.hasTool(id)) itemStarted(item);
        out.toolResult(id, { output: "" });
        break;
      case "contextCompaction":
        out.working();
        break;
    }
  }

  function handle(method: string, params: CodexParams) {
    switch (method) {
      case "item/started":
        if (params.item) itemStarted(params.item);
        return;
      case "item/completed":
        if (params.item) itemCompleted(params.item);
        return;
      case "item/agentMessage/delta":
        if (params.itemId && params.delta) textDelta(params.itemId, "text", params.delta);
        return;
      case "item/reasoning/summaryTextDelta":
      case "item/reasoning/textDelta":
        if (params.itemId && params.delta) textDelta(params.itemId, "reasoning", params.delta);
        return;
      case "item/reasoning/summaryPartAdded":
        // A new section of the summary: keep it apart from the last one.
        if (params.itemId && openText.has(params.itemId)) out.textDelta(params.itemId, "\n\n");
        return;
      case "item/commandExecution/outputDelta": {
        const id = params.itemId;
        if (!id || !params.delta) return;
        const next = (commandOutput.get(id) ?? "") + params.delta;
        commandOutput.set(id, next);
        out.toolProgress(id, next);
        return;
      }
      case "turn/plan/updated": {
        // Each update is one todo-list step, like a TodoWrite call.
        const todos = (params.plan ?? []).map((p) => ({
          content: p.step ?? "",
          status: p.status === "inProgress" ? "in_progress" : p.status === "completed" ? "completed" : "pending",
        }));
        if (todos.length === 0) return;
        const id = `codex-plan-${params.turnId ?? "turn"}-${++planUpdates}`;
        out.toolInput(id, "todowrite", { todos }, "todowrite");
        out.toolResult(id, { output: "" });
        return;
      }
      case "error":
        // Codex reports a failure it is about to retry; a final one fails
        // the turn (turn/completed, status failed) and reaches the bridge.
        if (params.willRetry) out.retrying(retryFromCodexError(params.error));
        return;
      case "thread/compacted":
        out.working();
        return;
    }
  }

  function push(event: CodexBridgeEvent) {
    out.ensureStarted();
    if (out.handleShared(event as { type: string } & Record<string, unknown>)) return;
    switch (event.type) {
      case "ready":
        out.startupPhase("session");
        break;
      case "session_started":
        out.startupPhase("model");
        break;
      case "codex_event":
        handle(event.method, event.params ?? {});
        break;
      case "usage":
        // Same consumer as the other agents' usage parts: the context bar.
        out.working();
        out.write({
          type: "data-opencode-usage",
          data: {
            source: event.source,
            tokens: event.tokens,
            breakdown: event.breakdown,
            ...(typeof event.contextWindow === "number" ? { contextWindow: event.contextWindow } : {}),
          },
          transient: true,
        } as never);
        break;
      case "end_turn":
        out.endTurn("codex-end-turn", { aborted: event.aborted === true });
        break;
      case "error":
        out.bridgeError(event.error, event.info ? failureFromCodexError(event.info, out.context) : undefined);
        break;
    }
  }

  return { push, end: (opts: TranslatorEndOptions = {}) => out.end(opts) };
}
