/**
 * Per-turn instructions for the Codex agent: the shared project context
 * (src/lib/agent/claude-code/system-prompt.ts is the single source of truth)
 * with the two things that differ for Codex — it reads and searches files
 * with shell commands rather than Read/Grep tools, and Botflow's platform
 * tools come from an MCP server named `botflow`. Passed to Codex as
 * developer instructions (on top of its own system prompt).
 */
import {
  buildClaudeCodeAppendPrompt,
  type BuildAppendPromptInput,
} from "@/lib/agent/claude-code/system-prompt";

export function buildCodexDeveloperInstructions(input: BuildAppendPromptInput): string {
  const base = buildClaudeCodeAppendPrompt(input)
    .replace("verify with `Grep`/`Read`", "verify with `rg`/`sed -n`")
    .replace("and `Grep` `Sources/`", "and `rg` `Sources/`");
  return [
    "You are running as the Codex agent inside this project's sandbox (a Linux VM the user owns; it is the isolation boundary, so commands run without approval prompts).",
    "Botflow's platform tools come from the MCP server named `botflow` (for example its `convex_deploy` and `ask_question` tools). The project context below refers to them by these short names. To ask the user a question, use the `ask_question` tool: there is no other way to reach them during a turn.",
    "",
    base,
  ].join("\n");
}
