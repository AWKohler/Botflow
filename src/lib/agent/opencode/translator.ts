/**
 * Translator: NDJSON events from the OpenCode bridge → AI SDK UIMessageChunk
 * stream, written to a `UIMessageStreamWriter`.
 *
 * Mirrors the Claude Code translator's interface and stream discipline
 * (src/lib/agent/claude-code/translator.ts): single start/start-step on first
 * event, GUARDED single finish (a duplicate `finish` chunk makes useChat
 * split the assistant turn into multiple bubbles), and a synthetic `endTurn`
 * tool call on turn completion so AgentPanel's end-of-turn detection fires
 * identically for every backend.
 *
 * OpenCode specifics (event shapes verified against 1.17.13 — see
 * docs/features/opencode-agent.md):
 *  - Text/reasoning stream two ways: `message.part.updated` carrying the
 *    part's ACCUMULATED text, and (newer servers) `message.part.delta`
 *    carrying only the new characters. We prefix-diff against what we've
 *    already emitted so either shape, or both, produces clean deltas.
 *  - The user's own prompt echoes back as a text part too — parts are
 *    filtered by their parent message's role (tracked from `message.updated`).
 *  - Tool parts carry { callID, tool, state.status: pending|running|
 *    completed|error }. MCP platform tools arrive as `botflow_<name>` and are
 *    stripped back to the short names the UI already renders for the CC path.
 */
import type { UIMessageStreamWriter } from "ai";
import {
  failureFromOpenCodeError,
  retryFromOpenCodeStatus,
  type OpenCodeErrorInfo,
} from "../failures";
import {
  TurnEmitter,
  type SharedBridgeEvent,
  type TranslatorEndOptions,
  type TranslatorOptions,
} from "../translator-core";

/* ----------------------------- bridge events ----------------------------- */

export interface OpenCodeUsageBreakdown {
  input: number;
  output: number;
  cacheCreate: number;
  cacheRead: number;
}

export type OpenCodeBridgeEvent =
  | SharedBridgeEvent
  | { type: "ready" }
  | { type: "session_started"; sessionId: string }
  | { type: "oc_event"; event: OpenCodeEvent }
  | {
      type: "usage";
      source: string;
      tokens: number;
      breakdown: OpenCodeUsageBreakdown;
      cost?: number;
    }
  | { type: "compact_boundary"; trigger: "manual" | "auto"; preTokens: number }
  | { type: "end_turn"; aborted?: boolean }
  /** `info` carries the session error's structured fields when there are any. */
  | { type: "error"; error: string; info?: OpenCodeErrorInfo };

/** Best-effort shapes for the opencode events we read. We model only the
 *  fields we touch (same approach as the CC translator's SDKMessage). */
interface OpenCodeEvent {
  type?: string;
  properties?: {
    part?: OpenCodePart;
    delta?: string;
    // message.part.delta:
    partID?: string;
    messageID?: string;
    field?: string;
    info?: { id?: string; role?: string; sessionID?: string };
    status?: { type?: string; message?: string; attempt?: number; next?: number };
    [k: string]: unknown;
  };
}

interface OpenCodePart {
  id?: string;
  messageID?: string;
  type?: string; // "text" | "reasoning" | "tool" | "step-start" | ...
  text?: string;
  time?: { start?: number; end?: number };
  // tool parts:
  callID?: string;
  tool?: string;
  state?: {
    status?: "pending" | "running" | "completed" | "error";
    input?: unknown;
    output?: string;
    error?: string;
    /** Tool-specific details: a shell's exit code and live output, an edit's diff. */
    metadata?: Record<string, unknown>;
  };
}

/* --------------------------- name normalization --------------------------- */

/**
 * Strip our MCP server prefix so platform tools render under the same short
 * names the CC path uses (`botflow_convex_deploy` → `convex_deploy`).
 * opencode joins with `_` (verified in source at v1.17.13); the `.` variant
 * is accepted defensively. Native tools are already lowercase and pass
 * through unchanged.
 */
export function normalizeOpenCodeToolName(name: string): string {
  if (name.startsWith("botflow_")) return name.slice("botflow_".length);
  if (name.startsWith("botflow.")) return name.slice("botflow.".length);
  return name;
}

/* ------------------------------- translator ------------------------------ */

interface StreamedTextState {
  kind: "text" | "reasoning";
  /** Text we've already emitted for this part id. */
  emitted: string;
  closed: boolean;
}

export function createOpenCodeTranslator(writer: UIMessageStreamWriter, options: TranslatorOptions = {}): {
  push: (event: OpenCodeBridgeEvent) => void;
  end: (opts?: TranslatorEndOptions) => void;
} {
  const out = new TurnEmitter(writer, options);
  /** message id → role, from message.updated — parts carry no role. */
  const messageRoleById = new Map<string, string>();
  const textParts = new Map<string, StreamedTextState>();

  function openTextPart(id: string, kind: "text" | "reasoning"): StreamedTextState {
    let entry = textParts.get(id);
    if (!entry) {
      entry = { kind, emitted: "", closed: false };
      textParts.set(id, entry);
      out.textStart(id, kind);
    }
    return entry;
  }

  /** A text or reasoning part with its ACCUMULATED text: emit what's new.
   *  `delta` covers a part delivered with only its new characters. */
  function streamTextPart(part: OpenCodePart, kind: "text" | "reasoning", delta?: string) {
    const id = part.id;
    if (!id) return;
    const entry = openTextPart(id, kind);
    if (entry.closed) return;

    const full = typeof part.text === "string" ? part.text : undefined;
    // A snapshot older than the deltas already sent has nothing new.
    if (full !== undefined && full !== entry.emitted && !entry.emitted.startsWith(full)) {
      // A part whose text diverged from what we emitted (revert/rewrite)
      // is sent whole; the UI part id keeps it in one block.
      const toEmit = full.startsWith(entry.emitted) ? full.slice(entry.emitted.length) : full;
      entry.emitted = full;
      out.textDelta(id, toEmit);
    } else if (full === undefined && delta) {
      entry.emitted += delta;
      out.textDelta(id, delta);
    }
    if (part.time?.end) {
      entry.closed = true;
      out.textEnd(id);
    }
  }

  /** `message.part.delta`: only the new characters of a text-like part. */
  function streamTextDelta(partId: string, delta: string) {
    const entry = textParts.get(partId);
    // The part's own `message.part.updated` always comes first and tells us
    // whether it is assistant text; a delta for an unknown part is not ours.
    if (!entry || entry.closed || !delta) return;
    entry.emitted += delta;
    out.textDelta(partId, delta);
  }

  function handleToolPart(part: OpenCodePart) {
    const toolCallId = part.callID;
    const status = part.state?.status;
    if (!toolCallId || !status) return;
    const nativeName = part.tool ?? "tool";
    const toolName = normalizeOpenCodeToolName(nativeName);

    out.toolStarted(toolCallId, toolName);
    if (status === "pending") return;
    out.toolInput(toolCallId, toolName, part.state?.input ?? {}, nativeName);

    const metadata = part.state?.metadata;
    if (status === "running") {
      // A running shell reports its output so far.
      const live = metadata?.output;
      if (typeof live === "string") out.toolProgress(toolCallId, live);
      return;
    }
    if (status === "completed") {
      out.toolResult(toolCallId, { output: part.state?.output ?? "", native: metadata });
    } else if (status === "error") {
      out.toolResult(toolCallId, { error: part.state?.error ?? "Tool failed", native: metadata });
    }
  }

  function handleOcEvent(event: OpenCodeEvent) {
    const t = event.type;
    const p = event.properties ?? {};

    if (t === "message.updated") {
      const info = p.info;
      if (info?.id && typeof info.role === "string") {
        messageRoleById.set(info.id, info.role);
      }
      return;
    }

    if (t === "message.part.updated") {
      const part = p.part;
      if (!part) return;
      // The user's prompt echoes back as parts too — only assistant-message
      // parts belong in the assistant stream. message.updated always precedes
      // its parts, so an unknown message id is treated as not-assistant.
      const role = part.messageID ? messageRoleById.get(part.messageID) : undefined;
      if (role !== "assistant") return;

      if (part.type === "text") streamTextPart(part, "text", p.delta);
      else if (part.type === "reasoning") streamTextPart(part, "reasoning", p.delta);
      else if (part.type === "tool") handleToolPart(part);
      // step-start / step-finish / snapshot / file → nothing to render.
      return;
    }

    if (t === "message.part.delta") {
      if (p.field === "text" && typeof p.partID === "string" && typeof p.delta === "string") {
        streamTextDelta(p.partID, p.delta);
      }
      return;
    }

    if (t === "session.status") {
      const status = p.status;
      if (status?.type === "retry") {
        out.retrying(retryFromOpenCodeStatus(status));
        // Released iOS builds read this part by name.
        out.write({
          type: "data-opencode-status",
          data: {
            status: "retrying",
            ...(status.message ? { message: String(status.message) } : {}),
          },
          transient: true,
        } as never);
      }
      return;
    }

    if (t === "session.compacted") {
      out.working();
      return;
    }

    // session.updated / session.diff / session.idle / session.error /
    // permission.* are bridge- or route-level concerns — nothing to render.
  }

  function push(event: OpenCodeBridgeEvent) {
    out.ensureStarted();
    if (out.handleShared(event as { type: string } & Record<string, unknown>)) return;
    switch (event.type) {
      case "ready":
        // The bridge is up; it starts the opencode server and opens a session.
        out.startupPhase("session");
        break;
      case "session_started":
        // Also captured by the route. The prompt goes to the model next.
        out.startupPhase("model");
        break;
      case "oc_event":
        if (event.event) handleOcEvent(event.event);
        break;
      case "usage":
        // Same consumer as the CC path's usage part: the context-usage bar.
        out.working();
        out.write({
          type: "data-opencode-usage",
          data: {
            source: event.source,
            tokens: event.tokens,
            breakdown: event.breakdown,
            ...(typeof event.cost === "number" ? { cost: event.cost } : {}),
          },
          transient: true,
        } as never);
        break;
      case "compact_boundary":
        out.write({
          type: "data-opencode-compact-boundary",
          data: {
            trigger: event.trigger,
            preTokens: event.preTokens,
            at: Date.now(),
          },
          transient: true,
        } as never);
        break;
      case "end_turn":
        // On a user abort there's no completed turn to mark — the endTurn
        // synthesis is skipped (in-sandbox turns are never auto-resubmitted,
        // so nothing loops) but the stream still closes cleanly.
        out.endTurn("opencode-end-turn", { aborted: event.aborted === true });
        break;
      case "error":
        out.bridgeError(
          event.error,
          event.info ? failureFromOpenCodeError(event.info, out.context) : undefined,
        );
        break;
    }
  }

  function end(opts: TranslatorEndOptions = {}) {
    out.end(opts);
  }

  return { push, end };
}
