/**
 * Translator: NDJSON events from the Claude Code bridge → AI SDK
 * UIMessageChunk stream, written to a `UIMessageStreamWriter`.
 *
 * The bridge emits SDK messages from `@anthropic-ai/claude-agent-sdk` wrapped
 * in `{ type: "sdk_message", message }`, plus a few events of its own
 * (coalesced text deltas, tool starts, the turn summary). This file reads
 * Claude Code's protocol; everything the two agents share (work items, the
 * status line, failures, closing open work when a turn ends) lives in
 * `../translator-core.ts`.
 *
 * Tool names are normalized to lowercase native ("Read" → "read", "Bash" →
 * "bash", etc.) so labels match the OpenCode path.
 */
import type { UIMessageStreamWriter } from "ai";
import {
  claudeLimitRejected,
  failureFromClaudeResult,
  retryFromClaudeApiRetry,
  type ClaudeApiRetryMessage,
  type ClaudeRateLimitInfo,
  type ClaudeResultMessage,
} from "../failures";
import {
  TurnEmitter,
  type SharedBridgeEvent,
  type TranslatorEndOptions,
  type TranslatorOptions,
} from "../translator-core";
import { finishWorkItem, startWorkItem, type WorkItem } from "../work-items";

export type { TranslatorOptions, TranslatorEndOptions } from "../translator-core";

/* ----------------------------- bridge events ----------------------------- */

export type BridgeEvent =
  | SharedBridgeEvent
  | { type: "ready" }
  | { type: "session_started"; sessionId: string }
  | { type: "sdk_message"; message: SDKMessage }
  /** Streamed text, batched by the bridge (one event per ~50ms, not per token). */
  | { type: "text_delta"; messageId: string; index: number; kind: "text" | "thinking"; delta: string }
  /** The model began a tool call; its input is still streaming. */
  | { type: "tool_start"; id: string; name: string }
  | { type: "tool_request"; reqId: number; tool: string; input: unknown }
  | {
      type: "usage";
      source: "assistant" | "result";
      tokens: number;
      breakdown: {
        input: number;
        output: number;
        cacheCreate: number;
        cacheRead: number;
      };
    }
  | { type: "compact_boundary"; trigger: "manual" | "auto"; preTokens: number }
  | { type: "compacting" }
  | { type: "end_turn" }
  | { type: "error"; error: string };

/** A best-effort shape for `SDKMessage` from @anthropic-ai/claude-agent-sdk.
 *  We don't depend on the SDK directly in our Next.js bundle, so we model
 *  only the fields we actually read. */
interface SDKMessage {
  type?: string; // "assistant" | "user" | "result" | "system" | "rate_limit_event" | ...
  subtype?: string;
  session_id?: string;
  message?: {
    role?: "assistant" | "user";
    content?: ContentBlock[] | string;
    id?: string;
  };
  /** Set on assistant/user messages produced INSIDE a Task subagent. Its value
   *  is the `tool_use` id of the originating Task call, so we can group a
   *  subagent's inner work under the parent Task step in the UI instead of
   *  flattening it into the main thread. `null`/absent on the main thread. */
  parent_tool_use_id?: string | null;
  /** On tool-result user messages: the tool's structured output (per tool). */
  tool_use_result?: unknown;
  // Result message:
  result?: string;
  errors?: string[];
  is_error?: boolean;
  api_error_status?: number | null;
  terminal_reason?: string;
  usage?: unknown;
  // system/api_retry:
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error_status?: number | null;
  error?: string;
  // system/status:
  status?: string;
  // rate_limit_event:
  rate_limit_info?: ClaudeRateLimitInfo;
}

/** One step inside a subagent's inner timeline, surfaced to the UI as part of
 *  the `data-claude-code-subagent` payload keyed by the parent Task tool id. */
export type SubagentStep =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      toolCallId: string;
      toolName: string;
      input: unknown;
      status: "running" | "done" | "error";
      output?: string;
      /** The step as a work item (absent on turns saved before work items). */
      item?: WorkItem;
    };

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: unknown; is_error?: boolean }
  | { type: "thinking"; thinking: string }
  | { type: string; [k: string]: unknown }; // unknown future block types

/* ----------------------------- name normalization ----------------------------- */

/**
 * Map Claude Code's PascalCase tool names to lowercase. Anything we don't
 * recognize passes through unchanged (already lowercase, MCP tools, etc.).
 */
export function normalizeToolName(name: string): string {
  switch (name) {
    case "Read":
    case "Edit":
    case "Bash":
    case "Write":
    case "Grep":
    case "Glob":
    case "Task":
    case "WebFetch":
    case "WebSearch":
    case "MultiEdit":
    case "NotebookEdit":
    case "TodoWrite":
    case "BashOutput":
    case "KillShell":
      return name.toLowerCase();
    case "Agent":
      // Newer CLIs renamed the Task tool; the panel nests a subagent's steps
      // under a tool called "task".
      return "task";
    case "AskUserQuestion":
      // Claude Code's native question tool. The bridge answers it through the
      // same host ask_question flow as the MCP tool; renaming it here lets the
      // AgentPanel render the same QuestionPrompt card for both.
      return "ask_question";
    default:
      return name;
  }
}

/**
 * Convert Claude Code's native AskUserQuestion input — { questions: [{
 * question, header?, options: [{ label, description? }], multiSelect? }] } —
 * into the shared QuestionConfig shape the QuestionPrompt UI expects (ids on
 * questions and options). Ids must match the bridge script's conversion
 * ("q-{i}" / "opt-{i}-{j}") so the user's selectedIds line up with the row
 * the bridge created on the host.
 */
function convertNativeQuestionInput(input: unknown): unknown {
  const raw = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(raw)) return input;
  return {
    questions: raw.map((q, qi) => {
      const qq = (q ?? {}) as {
        question?: unknown;
        header?: unknown;
        options?: unknown;
        multiSelect?: unknown;
      };
      return {
        id: `q-${qi}`,
        ...(qq.header ? { header: String(qq.header) } : {}),
        question: typeof qq.question === "string" ? qq.question : "",
        options: (Array.isArray(qq.options) ? qq.options : []).map((opt, oi) => {
          const oo = (opt ?? {}) as { label?: unknown; description?: unknown };
          return {
            id: `opt-${qi}-${oi}`,
            label: typeof oo.label === "string" ? oo.label : `Option ${oi + 1}`,
            ...(oo.description ? { description: String(oo.description) } : {}),
          };
        }),
        multiSelect: qq.multiSelect === true,
      };
    }),
  };
}

/* ------------------------------- translator ------------------------------ */

/** A text or thinking block the bridge is streaming. */
interface StreamedBlock {
  index: number;
  kind: "text" | "reasoning";
  partId: string;
  emitted: string;
  done: boolean;
}

export function createTranslator(writer: UIMessageStreamWriter, options: TranslatorOptions = {}): {
  push: (event: BridgeEvent) => void;
  end: (opts?: TranslatorEndOptions) => void;
} {
  const out = new TurnEmitter(writer, options);
  /** Blocks streamed so far, per assistant message id. */
  const streamed = new Map<string, StreamedBlock[]>();
  /** Accumulated inner steps for each Task subagent, keyed by the parent Task
   *  tool-use id. Emitted as a single reconciled `data-claude-code-subagent`
   *  part per subagent so the UI can nest the work under its Task step. */
  const subagents = new Map<string, SubagentStep[]>();
  let blockCounter = 0;
  let lastRateLimit: ClaudeRateLimitInfo | null = null;

  function contentBlocks(message: SDKMessage["message"]): ContentBlock[] {
    return Array.isArray(message?.content) ? message.content : [];
  }

  /* ------------------------------ main thread ---------------------------- */

  function handleTextDelta(event: Extract<BridgeEvent, { type: "text_delta" }>) {
    if (!event.delta) return;
    const kind = event.kind === "thinking" ? "reasoning" : "text";
    let blocks = streamed.get(event.messageId);
    if (!blocks) {
      blocks = [];
      streamed.set(event.messageId, blocks);
    }
    let block = blocks.find((b) => b.index === event.index);
    if (!block) {
      block = {
        index: event.index,
        kind,
        partId: `${kind === "text" ? "t" : "r"}-${event.messageId}-${event.index}`,
        emitted: "",
        done: false,
      };
      blocks.push(block);
      out.textStart(block.partId, kind);
    }
    if (block.done) return;
    block.emitted += event.delta;
    out.textDelta(block.partId, event.delta);
  }

  /**
   * A completed text or thinking block. If the bridge streamed it, finish
   * that stream (sending whatever the deltas had not yet covered); if not
   * (an older bridge, or a block that never streamed), write it whole.
   */
  function completeTextBlock(messageId: string | undefined, kind: "text" | "reasoning", full: string) {
    const block = messageId ? streamed.get(messageId)?.find((b) => b.kind === kind && !b.done) : undefined;
    if (block) {
      if (full.startsWith(block.emitted)) out.textDelta(block.partId, full.slice(block.emitted.length));
      block.done = true;
      out.textEnd(block.partId);
      return;
    }
    if (!full) return;
    out.textBlock(`${kind === "text" ? "t" : "r"}-${blockCounter++}-${Date.now()}`, kind, full);
  }

  function handleAssistant(message: SDKMessage["message"]) {
    for (const block of contentBlocks(message)) {
      if (block.type === "text") {
        completeTextBlock(message?.id, "text", (block as { text: string }).text ?? "");
      } else if (block.type === "thinking") {
        completeTextBlock(message?.id, "reasoning", (block as { thinking: string }).thinking ?? "");
      } else if (block.type === "tool_use") {
        const toolBlock = block as { id: string; name: string; input: unknown };
        const input =
          toolBlock.name === "AskUserQuestion"
            ? convertNativeQuestionInput(toolBlock.input)
            : toolBlock.input;
        out.toolInput(toolBlock.id, normalizeToolName(toolBlock.name), input, toolBlock.name);
      }
    }
  }

  function handleUserMessage(m: SDKMessage) {
    // The SDK echoes tool_result blocks as user messages. Each becomes the
    // result of its originating tool call.
    const results = contentBlocks(m.message).filter((b) => b.type === "tool_result");
    for (const block of results) {
      const tr = block as { tool_use_id: string; content: unknown; is_error?: boolean };
      // The structured result describes the message's one tool call.
      const native = results.length === 1 ? m.tool_use_result : undefined;
      if (tr.is_error) {
        out.toolResult(tr.tool_use_id, { error: stringifyContent(tr.content), native });
      } else {
        out.toolResult(tr.tool_use_id, { output: tr.content ?? "", native });
      }
    }
  }

  /* ------------------------------- subagents ----------------------------- */

  /** Cap on per-step output/text so a chatty subagent can't bloat the
   *  persisted message payload. The full output still lives in the sandbox; the
   *  UI only needs a preview. */
  const SUBAGENT_TEXT_CAP = 2000;

  function emitSubagent(parentId: string) {
    out.write({
      type: "data-claude-code-subagent",
      // Stable id → AI SDK reconciles each snapshot in place rather than
      // appending a new part per update. One part per subagent.
      id: parentId,
      data: {
        parentToolUseId: parentId,
        steps: subagents.get(parentId) ?? [],
      },
    } as never);
  }

  /** Assistant message emitted from inside a Task subagent. We accumulate its
   *  text / thinking / tool_use blocks into the subagent's step list instead of
   *  writing them to the main stream (which would attribute the subagent's work
   *  to the top-level assistant). */
  function handleSubagentAssistant(parentId: string, message: SDKMessage["message"]) {
    const steps = subagents.get(parentId) ?? [];
    for (const block of contentBlocks(message)) {
      if (block.type === "text") {
        const text = (block as { text: string }).text;
        if (text) steps.push({ kind: "text", text: text.slice(0, SUBAGENT_TEXT_CAP) });
      } else if (block.type === "thinking") {
        const text = (block as { thinking: string }).thinking;
        if (text) steps.push({ kind: "thinking", text: text.slice(0, SUBAGENT_TEXT_CAP) });
      } else if (block.type === "tool_use") {
        const tb = block as { id: string; name: string; input: unknown };
        steps.push({
          kind: "tool",
          toolCallId: tb.id,
          toolName: normalizeToolName(tb.name),
          input: tb.input ?? {},
          status: "running",
          item: startWorkItem({ id: tb.id, name: tb.name, input: tb.input }, { root: out.workspaceRoot }),
        });
      }
    }
    subagents.set(parentId, steps);
    emitSubagent(parentId);
  }

  /** Tool_result echoed back inside a subagent — match it to its in-flight tool
   *  step by tool_use_id and attach the output. */
  function handleSubagentUser(parentId: string, m: SDKMessage) {
    const steps = subagents.get(parentId);
    if (!steps) return;
    const results = contentBlocks(m.message).filter((b) => b.type === "tool_result");
    for (const block of results) {
      const tr = block as { tool_use_id: string; content: unknown; is_error?: boolean };
      const step = steps.find((s) => s.kind === "tool" && s.toolCallId === tr.tool_use_id);
      if (step && step.kind === "tool") {
        const text = stringifyContent(tr.content);
        step.output = text.slice(0, SUBAGENT_TEXT_CAP);
        step.status = tr.is_error ? "error" : "done";
        if (step.item) {
          step.item = finishWorkItem(
            step.item,
            tr.is_error
              ? { error: text }
              : { output: tr.content, native: results.length === 1 ? m.tool_use_result : undefined },
            { root: out.workspaceRoot },
          );
        }
      }
    }
    emitSubagent(parentId);
  }

  /** The turn is over: a subagent step still running never finished. */
  function settleSubagents() {
    for (const [parentId, steps] of subagents) {
      let changed = false;
      for (const step of steps) {
        if (step.kind === "tool" && step.status === "running") {
          step.status = "error";
          step.output = "Interrupted: the turn ended before this finished.";
          if (step.item) step.item = { ...step.item, status: "interrupted" };
          changed = true;
        }
      }
      if (changed) {
        try { emitSubagent(parentId); } catch { /* writer closed */ }
      }
    }
  }

  /* -------------------------------- events ------------------------------- */

  function handleSdkMessage(m: SDKMessage) {
    const t = m.type;
    // Messages tagged with parent_tool_use_id originate inside a Task
    // subagent — route them to the nested subagent timeline rather than the
    // main thread.
    const parentId =
      typeof m.parent_tool_use_id === "string" && m.parent_tool_use_id ? m.parent_tool_use_id : null;

    if (t === "assistant") {
      if (parentId) handleSubagentAssistant(parentId, m.message);
      else handleAssistant(m.message);
      return;
    }
    if (t === "user") {
      if (parentId) handleSubagentUser(parentId, m);
      else handleUserMessage(m);
      return;
    }
    if (t === "system") {
      if (m.subtype === "init") {
        // The session is open; the first request to the model is next.
        out.startupPhase("model");
      } else if (m.subtype === "api_retry") {
        out.retrying(retryFromClaudeApiRetry(m as ClaudeApiRetryMessage));
      } else if (m.subtype === "status" && m.status === "compacting") {
        out.compacting();
      }
      return;
    }
    if (t === "rate_limit_event") {
      if (m.rate_limit_info) lastRateLimit = m.rate_limit_info;
      return;
    }
    if (t === "result") {
      // The finish itself is written on end_turn; this only records why the
      // turn failed, if it did.
      const failure = failureFromClaudeResult(
        m as ClaudeResultMessage,
        claudeLimitRejected(lastRateLimit) ? lastRateLimit : null,
        out.context,
      );
      if (failure) out.fail(failure);
    }
    // Everything else (hook events, tool progress, …) has nothing to render.
  }

  function push(event: BridgeEvent) {
    out.ensureStarted();
    if (out.handleShared(event as { type: string } & Record<string, unknown>)) return;
    switch (event.type) {
      case "ready":
        // The bridge process is up and is opening the agent's session.
        out.startupPhase("session");
        break;
      case "session_started":
        // Stored by the route; not surfaced to the UI.
        break;
      case "sdk_message":
        if (event.message) handleSdkMessage(event.message);
        break;
      case "text_delta":
        handleTextDelta(event);
        break;
      case "tool_start":
        if (event.id) out.toolStarted(event.id, normalizeToolName(event.name));
        break;
      case "tool_request":
        // Host RPC — not surfaced to the UI directly. The route handles it
        // and the response flows back through SDK messages.
        break;
      case "usage":
        // The SDK's real token usage, for the context-usage bar. Fresh usage
        // also means the model answered: any retry notice is over.
        out.working();
        out.write({
          type: "data-claude-code-usage",
          data: {
            source: event.source,
            tokens: event.tokens,
            breakdown: event.breakdown,
          },
          transient: true,
        } as never);
        break;
      case "compact_boundary":
        // Auto- or user-initiated compaction. The next assistant usage will
        // be much smaller; the UI marks the boundary and resets the bar.
        out.working();
        out.write({
          type: "data-claude-code-compact-boundary",
          data: {
            trigger: event.trigger,
            preTokens: event.preTokens,
            at: Date.now(),
          },
          transient: true,
        } as never);
        break;
      case "compacting":
        out.compacting();
        // Released iOS builds read this part by name.
        out.write({
          type: "data-claude-code-status",
          data: { status: "compacting" },
          transient: true,
        } as never);
        break;
      case "end_turn":
        settleSubagents();
        out.endTurn("claude-code-end-turn");
        break;
      case "error":
        settleSubagents();
        out.bridgeError(event.error);
        break;
    }
  }

  function end(opts: TranslatorEndOptions = {}) {
    if (opts.turnOver || out.isTerminal) settleSubagents();
    out.end(opts);
  }

  return { push, end };
}

/** Best-effort string-form for tool result content (which can be string,
 *  array of blocks, or arbitrary JSON). */
function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c && typeof c === "object" && "text" in c) {
          return String((c as { text: unknown }).text);
        }
        return JSON.stringify(c);
      })
      .join("");
  }
  try {
    return JSON.stringify(content);
  } catch {
    return String(content);
  }
}
