/**
 * The one way a turn starts.
 *
 * The agent routes and the thread queue name the agent they expect; a turn in
 * a hackathon project may run on a lineup entry instead, which names its own
 * agent. That is decided here, on the server, before any starter runs.
 */
import type { AgentBackend } from "@/lib/agent/backend-resolution";
import { hackathonRefusalResponse, resolveHackathonTurn, type HackathonTurnResolution } from "@/lib/hackathon/turn";
import { logHackathonEvent } from "@/lib/hackathon/store";
import { extractCurrentUserText } from "@/lib/agent/turn-input";
import { startClaudeCodeTurn } from "./claude-code";
import { startCodexTurn } from "./codex";
import { startOpenCodeTurn } from "./opencode";
import type { TurnStartContext, TurnStartResult } from "./types";

const STARTERS: Record<AgentBackend, (ctx: TurnStartContext) => Promise<TurnStartResult>> = {
  "claude-code": startClaudeCodeTurn,
  codex: startCodexTurn,
  opencode: startOpenCodeTurn,
};

/**
 * Start a turn on `preferred` (what the caller derived for an ordinary turn),
 * or on the hackathon entry's agent when the thread runs a hackathon model.
 */
export async function startAgentTurn(preferred: AgentBackend, ctx: TurnStartContext): Promise<TurnStartResult> {
  // Hackathons are an extra: if looking one up fails (its tables not migrated
  // yet, the database hiccuping), the turn runs the ordinary way.
  const resolved = await resolveHackathonTurn({
    userId: ctx.userId,
    projectId: ctx.projectId,
    storedModel: ctx.thread.model,
  }).catch((err): HackathonTurnResolution => {
    console.error("[hackathon] couldn't resolve the turn's model:", err);
    return { kind: "none" };
  });
  if (resolved.kind === "refuse") {
    return { ok: false, response: hackathonRefusalResponse(resolved.reason, resolved.message) };
  }
  if (resolved.kind === "none") return STARTERS[preferred](ctx);

  const { turn } = resolved;
  const result = await STARTERS[turn.entry.harness]({ ...ctx, hackathon: turn });
  if (result.ok) {
    void logHackathonEvent(turn.hackathon.id, "turn_started", ctx.userId, {
      projectId: ctx.projectId,
      projectName: ctx.project.name,
      threadId: ctx.thread.id,
      model: turn.entry.label,
      prompt: extractCurrentUserText(ctx.messages).slice(0, 280),
    });
  }
  return result;
}
