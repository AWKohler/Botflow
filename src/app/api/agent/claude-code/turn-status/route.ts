/**
 * GET /api/agent/claude-code/turn-status?projectId=...&threadId=...
 *
 * Lightweight (Redis-only) check the AgentPanel runs when an in-sandbox
 * agent stream (Claude Code or OpenCode — one shared turn registry) settles
 * without an endTurn: is the turn actually still alive in the sandbox (or
 * already finished there)? If so, the client REATTACHES to the turn's event
 * stream instead of firing an auto-continue nudge — the nudge would spawn a
 * second agent against a turn that never actually stopped.
 */
import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth/server";
import { requireProjectAccess } from "@/lib/project-access";
import { getTurnRecord } from "@/lib/agent/claude-code/turn-registry";
import { getThread } from "@/lib/agent/threads";
import { getStartupPhase } from "@/lib/agent/startup-phase";
import { enforce, identifierFor } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }
  const blocked = await enforce(identifierFor(userId, req), "poll");
  if (blocked) return blocked;

  const projectId = req.nextUrl.searchParams.get("projectId");
  const threadId = req.nextUrl.searchParams.get("threadId");
  if (!projectId || !threadId) {
    return NextResponse.json({ ok: false, error: "projectId and threadId required" }, { status: 400 });
  }

  const access = await requireProjectAccess(projectId, userId);
  if (!access) {
    return NextResponse.json({ ok: false, error: "Project not found" }, { status: 404 });
  }

  if (!(await getThread(projectId, threadId))) {
    return NextResponse.json({ ok: false, error: "Thread not found" }, { status: 404 });
  }

  const [record, startupPhase] = await Promise.all([
    getTurnRecord(projectId, threadId),
    getStartupPhase(threadId),
  ]);
  // "active" = there is a turn worth reattaching to: either the bridge may
  // still be running, or it finished normally and the event file holds the
  // tail of the stream the client never saw. A dead record means the bridge
  // exited without finishing — reattaching is pointless, auto-continue instead.
  const active = Boolean(record && !record.dead);
  return NextResponse.json({
    ok: true,
    active,
    endedNormally: Boolean(record?.endedNormally),
    turnId: record?.turnId ?? null,
    startedAt: record?.startedAt ?? null,
    // Which user message spawned this turn — mount-time recovery matches it
    // against the transcript's trailing user message so it never replays a
    // record that belongs to some earlier turn. Null on pre-field records.
    userMessageId: record?.userMessageId ?? null,
    // Which agent is running it, so the panel can offer what that agent
    // supports (see capabilities.ts) to someone who did not start the turn.
    backend: record?.backend ?? null,
    // Who started it: only they may send messages into it.
    startedBy: record?.userId ?? null,
    // What a turn that has no stream yet is doing (waking the sandbox,
    // installing, launching). Null once the bridge is up.
    startupPhase,
  });
}
