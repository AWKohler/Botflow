/**
 * The data parts both translators emit beside text, reasoning and tool parts.
 *
 * One vocabulary for every agent (`data-agent-*`): the panel reads these and
 * never asks which agent produced them. The older per-agent parts
 * (`data-claude-code-usage`, `data-opencode-usage`, `data-claude-code-status`,
 * `data-claude-code-subagent`, the compact-boundary parts) are still emitted
 * unchanged, because released builds of the iOS app read them by name.
 *
 * Pure: types and constants only, safe in the browser.
 */
import type { AgentFailure, AgentRetry } from "./failures";
import type { ChangedFile, WorkItem } from "./work-items";

/** Persisted. One per tool call, id `work-<toolCallId>`, updated in place. */
export const WORK_PART = "data-agent-work";
/** Transient. What the status line under the transcript should say. */
export const STATUS_PART = "data-agent-status";
/** Persisted. Why the turn failed. */
export const FAILURE_PART = "data-agent-failure";
/** Persisted. The turn's checkpoint and the files it changed. */
export const TURN_PART = "data-agent-turn";
/** Persisted. A message the user sent into the running turn. */
export const STEER_PART = "data-agent-steer";
/** Transient. Live output of a running command. */
export const PROGRESS_PART = "data-agent-progress";

/**
 * Steps a turn goes through before the model starts answering. Each is
 * reported from a real event (a sandbox call returning, a bridge line, an
 * agent message), never from a timer.
 */
export type StartupPhase =
  /** Waking or creating the project's sandbox. */
  | "sandbox"
  /** Installing or updating the agent inside the sandbox. */
  | "installing"
  /** Launching the agent process. */
  | "launching"
  /** The agent is up and opening its session. */
  | "session"
  /** The request is on its way to the model. */
  | "model";

export const STARTUP_PHASE_LABEL: Record<StartupPhase, string> = {
  sandbox: "Waking the sandbox",
  installing: "Setting up the agent",
  launching: "Starting the agent",
  session: "Opening the session",
  model: "Connecting to the model",
};

export type AgentStatus =
  | { state: "starting"; phase: StartupPhase }
  | { state: "retrying"; retry: AgentRetry }
  | { state: "compacting" }
  /** Nothing special: the agent is working. Clears the states above. */
  | { state: "working" };

export interface WorkPartData {
  item: WorkItem;
}

export interface FailurePartData {
  failure: AgentFailure;
}

export interface TurnPartData {
  turnId: string;
  /** A snapshot from before this turn exists, so the turn can be undone. */
  checkpoint: boolean;
  /** Files that differ between the turn's start and its end. */
  files: ChangedFile[];
  /** More files changed than are listed. */
  truncated?: boolean;
  /** The turn can be undone, but its changed files could not be listed. */
  filesUnknown?: boolean;
  /**
   * The agent's own id for the last entry of this turn. Rewinding to the end
   * of this turn resumes the agent's session from here.
   */
  sessionHead?: string;
}

export interface SteerPartData {
  id: string;
  text: string;
  /** Who sent it (shared threads). */
  userId?: string;
}

export interface ProgressPartData {
  toolCallId: string;
  /** The end of the command's output so far. */
  output: string;
}

/** Id of the work part for a tool call. */
export function workPartId(toolCallId: string): string {
  return `work-${toolCallId}`;
}
