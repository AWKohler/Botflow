/**
 * What each agent backend can do.
 *
 * The panel and the routes read these flags and never test a backend's name,
 * so adding an agent is "write its bridge and translator, declare what it
 * supports" with no changes to the UI. Declare only what the agent really
 * does: a flag left on that fails at runtime is a bug, and an action hidden
 * by a flag is better than one that errors.
 *
 * Pure: safe in the browser.
 */
import type { AgentBackend } from "./backend-resolution";

export interface AgentCapabilities {
  /** Name shown to people: "Claude Code", "OpenCode", "Codex". */
  label: string;
  /** Text arrives token by token. */
  streamsText: boolean;
  /** A running command's output arrives while it runs. */
  streamsCommandOutput: boolean;
  /** A subagent's inner steps are reported, not only its final answer. */
  subagentTimeline: boolean;
  /** A message can be delivered into a running turn. */
  steering: boolean;
  /**
   * How a rewind restores the conversation: `native` resumes the agent's own
   * session at the earlier point; `summary` starts a fresh session that is
   * given the remaining conversation as text.
   */
  conversationRewind: "native" | "summary";
  /** The agent reports its own retries of failed model requests. */
  reportsRetries: boolean;
  /** The agent reports when a plan limit resets. */
  reportsLimitReset: boolean;
}

export const AGENT_CAPABILITIES: Record<AgentBackend, AgentCapabilities> = {
  "claude-code": {
    label: "Claude Code",
    streamsText: true,
    streamsCommandOutput: false,
    subagentTimeline: true,
    steering: true,
    conversationRewind: "native",
    reportsRetries: true,
    reportsLimitReset: true,
  },
  // Codex CLI's app-server: streamed text and command output, turn/steer
  // mid-turn, its own retry notices (error with willRetry) and the ChatGPT
  // plan's rate-limit windows (resetsAt).
  codex: {
    label: "Codex",
    streamsText: true,
    streamsCommandOutput: true,
    subagentTimeline: false,
    steering: true,
    conversationRewind: "summary",
    reportsRetries: true,
    reportsLimitReset: true,
  },
  opencode: {
    label: "OpenCode",
    streamsText: true,
    streamsCommandOutput: true,
    subagentTimeline: false,
    steering: true,
    conversationRewind: "summary",
    reportsRetries: true,
    reportsLimitReset: false,
  },
};

export function capabilitiesFor(backend: AgentBackend | null | undefined): AgentCapabilities {
  return AGENT_CAPABILITIES[backend ?? "opencode"] ?? AGENT_CAPABILITIES.opencode;
}
