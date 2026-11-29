/**
 * The part of a translator that is the same for every agent.
 *
 * Each agent's translator reads its own native events and calls this emitter
 * with provider-neutral facts ("a tool started", "it finished", "the agent is
 * retrying", "the turn failed"). The emitter writes the AI SDK stream chunks
 * and the `data-agent-*` parts, and owns the rules that must hold for every
 * agent:
 *
 *   - one `start` and one guarded `finish` per turn (a second `finish` makes
 *     useChat split the turn into several bubbles);
 *   - every tool call gets a work item, updated in place;
 *   - when the turn ends, however it ends, nothing is left open: unfinished
 *     tool calls are closed as interrupted and open text is ended.
 */
import type { UIMessageChunk, UIMessageStreamWriter } from "ai";
import {
  failureFromText,
  type AgentFailure,
  type AgentRetry,
  type BillingMode,
  type FailureContext,
} from "./failures";
import {
  FAILURE_PART,
  PROGRESS_PART,
  STATUS_PART,
  STEER_PART,
  TURN_PART,
  WORK_PART,
  workPartId,
  type AgentStatus,
  type StartupPhase,
  type TurnPartData,
} from "./stream-parts";
import {
  finishWorkItem,
  interruptWorkItem,
  startWorkItem,
  type ChangedFile,
  type ToolResultInput,
  type WorkItem,
} from "./work-items";

/** Options shared by every translator. */
export interface TranslatorOptions {
  /** Id for the assistant message this turn produces. A deterministic id
   *  (assistantMessageIdForTurn) lets the live stream, a reattach replay, and
   *  the server-side persistence all write the SAME message. */
  messageId?: string;
}

/** How a translator is told the stream is over. */
export interface TranslatorEndOptions {
  /**
   * The turn itself is over, even though no end event was seen (the bridge
   * process is gone). Without this, a stream that merely lost its connection
   * leaves open tool calls open, because the turn is still running.
   */
  turnOver?: boolean;
}

/** Events both bridges emit with the same shape. */
export type SharedBridgeEvent =
  /** Who pays for the turn; decides the wording of limit and auth failures. */
  | { type: "context"; provider?: string; billing?: BillingMode; cwd?: string }
  /** A message the user sent into the running turn was taken by the agent. */
  | { type: "steer"; id: string; text: string; userId?: string }
  /** The turn's checkpoint and what changed since it. */
  | {
      type: "turn_summary";
      turnId: string;
      checkpoint: boolean;
      files?: ChangedFile[];
      truncated?: boolean;
      filesUnknown?: boolean;
      sessionHead?: string;
    };

const INTERRUPTED_TEXT = "Interrupted: the turn ended before this finished.";
const MAX_PROGRESS_CHARS = 4_000;
const MAX_SUMMARY_FILES = 200;

interface ToolState {
  name: string;
  item: WorkItem | null;
  /** How far the AI SDK tool lifecycle has been written. */
  phase: "input-start" | "input-available" | "closed";
  lastProgress?: string;
}

export class TurnEmitter {
  private started = false;
  private finished = false;
  private terminal = false;
  private readonly tools = new Map<string, ToolState>();
  private readonly openText = new Map<string, "text" | "reasoning">();
  private status: string | null = null;
  private failed: AgentFailure | null = null;
  readonly context: FailureContext = {};
  /** The agent's working directory; work items show paths relative to it. */
  private root: string | undefined;

  constructor(
    private readonly writer: UIMessageStreamWriter,
    private readonly options: TranslatorOptions = {},
  ) {}

  /* ------------------------------ plumbing ------------------------------ */

  write(chunk: UIMessageChunk): void {
    this.writer.write(chunk);
  }

  private data(type: string, data: unknown, extra?: { id?: string; transient?: boolean }): void {
    this.write({ type, data, ...extra } as unknown as UIMessageChunk);
  }

  /** Emit the stream's `start` once. Call before anything else is written. */
  ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.write(this.options.messageId ? { type: "start", messageId: this.options.messageId } : { type: "start" });
    this.write({ type: "start-step" });
  }

  get hasStarted(): boolean {
    return this.started;
  }

  /** A terminal event (end of turn, or an error) has been written. */
  get isTerminal(): boolean {
    return this.terminal;
  }

  get failure(): AgentFailure | null {
    return this.failed;
  }

  get workspaceRoot(): string | undefined {
    return this.root;
  }

  /* -------------------------------- text -------------------------------- */

  textStart(id: string, kind: "text" | "reasoning"): void {
    if (this.openText.has(id)) return;
    this.openText.set(id, kind);
    this.working();
    this.write(kind === "text" ? { type: "text-start", id } : { type: "reasoning-start", id });
  }

  textDelta(id: string, delta: string): void {
    const kind = this.openText.get(id);
    if (!kind || !delta) return;
    this.write(kind === "text" ? { type: "text-delta", id, delta } : { type: "reasoning-delta", id, delta });
  }

  textEnd(id: string): void {
    const kind = this.openText.get(id);
    if (!kind) return;
    this.openText.delete(id);
    this.write(kind === "text" ? { type: "text-end", id } : { type: "reasoning-end", id });
  }

  /** A complete block that was not streamed. */
  textBlock(id: string, kind: "text" | "reasoning", text: string): void {
    this.textStart(id, kind);
    this.textDelta(id, text);
    this.textEnd(id);
  }

  /* -------------------------------- tools ------------------------------- */

  /** The agent has begun a tool call; its input may still be streaming. */
  toolStarted(id: string, name: string): void {
    if (this.tools.has(id)) return;
    this.tools.set(id, { name, item: null, phase: "input-start" });
    this.working();
    this.write({ type: "tool-input-start", toolCallId: id, toolName: name });
  }

  /**
   * The tool call's input is complete. `nativeName` is the agent's own tool
   * name (work items are classified from it); `name` is the one written to
   * the stream.
   */
  toolInput(id: string, name: string, input: unknown, nativeName: string = name): void {
    this.toolStarted(id, name);
    const state = this.tools.get(id)!;
    if (state.phase !== "input-start") return;
    state.phase = "input-available";
    state.name = name;
    this.write({ type: "tool-input-available", toolCallId: id, toolName: name, input: input ?? {} });
    state.item = startWorkItem({ id, name: nativeName, input }, { root: this.root });
    this.emitWork(state.item);
  }

  /** The tool call finished. `output` is written to the stream as given. */
  toolResult(id: string, result: ToolResultInput & { output?: unknown }): void {
    const state = this.tools.get(id);
    if (!state || state.phase === "closed") return;
    if (state.phase === "input-start") {
      // A result with no input seen: still close the lifecycle cleanly.
      this.toolInput(id, state.name, {});
    }
    state.phase = "closed";
    if (result.error !== undefined) {
      this.write({ type: "tool-output-error", toolCallId: id, errorText: result.error || "Tool failed" });
    } else {
      this.write({ type: "tool-output-available", toolCallId: id, output: result.output ?? "" });
    }
    if (state.item) {
      state.item = finishWorkItem(state.item, result, { root: this.root });
      this.emitWork(state.item);
    }
  }

  /** Live output of a running command (transient: never saved). */
  toolProgress(id: string, output: string): void {
    const state = this.tools.get(id);
    if (!state || state.phase === "closed" || !output) return;
    const tail = output.length > MAX_PROGRESS_CHARS ? output.slice(output.length - MAX_PROGRESS_CHARS) : output;
    if (state.lastProgress === tail) return;
    state.lastProgress = tail;
    this.data(PROGRESS_PART, { toolCallId: id, output: tail }, { transient: true });
  }

  isToolOpen(id: string): boolean {
    const state = this.tools.get(id);
    return Boolean(state && state.phase !== "closed");
  }

  hasTool(id: string): boolean {
    return this.tools.has(id);
  }

  private emitWork(item: WorkItem): void {
    this.data(WORK_PART, { item }, { id: workPartId(item.id) });
  }

  /* ------------------------------- status ------------------------------- */

  private setStatus(next: AgentStatus): void {
    const key = JSON.stringify(next);
    if (this.status === key) return;
    this.status = key;
    this.data(STATUS_PART, next, { transient: true });
  }

  startupPhase(phase: StartupPhase): void {
    this.setStatus({ state: "starting", phase });
  }

  retrying(retry: AgentRetry): void {
    this.setStatus({ state: "retrying", retry });
  }

  compacting(): void {
    this.setStatus({ state: "compacting" });
  }

  /** The agent is producing output again: drop any startup or retry notice. */
  working(): void {
    if (this.status === null) return;
    this.setStatus({ state: "working" });
    this.status = null;
  }

  /* ------------------------------ lifecycle ----------------------------- */

  /** Events with one shape across bridges. Returns true when handled. */
  handleShared(event: { type: string } & Record<string, unknown>): boolean {
    switch (event.type) {
      case "context": {
        if (typeof event.provider === "string") this.context.provider = event.provider;
        if (typeof event.billing === "string") this.context.billing = event.billing as BillingMode;
        if (typeof event.cwd === "string" && event.cwd) this.root = event.cwd;
        return true;
      }
      case "steer": {
        if (typeof event.id !== "string" || typeof event.text !== "string") return true;
        this.data(
          STEER_PART,
          { id: event.id, text: event.text, ...(typeof event.userId === "string" ? { userId: event.userId } : {}) },
          { id: `steer-${event.id}` },
        );
        return true;
      }
      case "turn_summary": {
        if (typeof event.turnId !== "string") return true;
        const all = Array.isArray(event.files) ? (event.files as ChangedFile[]) : [];
        const data: TurnPartData = {
          turnId: event.turnId,
          checkpoint: event.checkpoint === true,
          files: all.slice(0, MAX_SUMMARY_FILES),
          ...(event.truncated === true || all.length > MAX_SUMMARY_FILES ? { truncated: true } : {}),
          ...(event.filesUnknown === true ? { filesUnknown: true } : {}),
          ...(typeof event.sessionHead === "string" && event.sessionHead ? { sessionHead: event.sessionHead } : {}),
        };
        this.data(TURN_PART, data, { id: `turn-${event.turnId}` });
        return true;
      }
      default:
        return false;
    }
  }

  /**
   * The turn failed. Writes the structured failure (saved with the message)
   * and then the plain `error` chunk older clients show verbatim. A turn
   * that was stopped on purpose is not an error and writes neither.
   */
  fail(failure: AgentFailure): void {
    if (this.failed) return;
    this.failed = failure;
    if (failure.class === "stopped") return;
    this.data(FAILURE_PART, { failure }, { id: "failure" });
    this.write({ type: "error", errorText: failure.message });
  }

  /** The bridge reported an error and is exiting. */
  bridgeError(text: string, failure?: AgentFailure): void {
    this.fail(failure ?? failureFromText(text, this.context));
    this.terminal = true;
    this.settle();
    this.finish("error");
  }

  /** The turn ended normally (or was aborted cleanly). */
  endTurn(endTurnToolId: string, opts?: { aborted?: boolean }): void {
    this.terminal = true;
    this.settle();
    if (!opts?.aborted) {
      // The panel's end-of-turn detection looks for a tool named "endTurn".
      this.write({ type: "tool-input-available", toolCallId: endTurnToolId, toolName: "endTurn", input: { summary: "Done." } });
      this.write({ type: "tool-output-available", toolCallId: endTurnToolId, output: "Done." });
    }
    this.finish(this.failed && this.failed.class !== "stopped" ? "error" : "stop");
  }

  /** Close everything still open. Only correct once the turn is over. */
  private settle(): void {
    for (const id of [...this.openText.keys()]) {
      try { this.textEnd(id); } catch { /* writer closed */ }
    }
    for (const [id, state] of this.tools) {
      if (state.phase === "closed") continue;
      try {
        if (state.phase === "input-start") {
          state.phase = "input-available";
          this.write({ type: "tool-input-available", toolCallId: id, toolName: state.name, input: {} });
        }
        state.phase = "closed";
        this.write({ type: "tool-output-error", toolCallId: id, errorText: INTERRUPTED_TEXT });
        if (state.item) {
          state.item = interruptWorkItem(state.item);
          this.emitWork(state.item);
        }
      } catch { /* writer closed */ }
    }
    this.working();
  }

  private finish(reason: "stop" | "error"): void {
    if (this.finished) return;
    this.finished = true;
    this.write({ type: "finish-step" });
    this.write({ type: "finish", finishReason: reason });
  }

  /**
   * The event source ran dry. After a terminal event this is a no-op apart
   * from the backstop `finish`. Without one, open work is closed only when
   * the caller knows the turn is over.
   */
  end(opts: TranslatorEndOptions = {}): void {
    if (opts.turnOver || this.terminal) {
      this.settle();
    } else {
      // The viewer's connection ended, not the turn: just end open text so
      // the client does not wait on it.
      for (const id of [...this.openText.keys()]) {
        try { this.textEnd(id); } catch { /* writer closed */ }
      }
    }
    if (this.started) {
      try { this.finish("stop"); } catch { /* writer closed */ }
    }
  }
}
