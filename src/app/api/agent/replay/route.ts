/**
 * POST /api/agent/replay — { messages, projectId, threadId }
 *
 * The Replay backend: answers a `/replay <fixture>` prompt by streaming a
 * recorded turn through the real translator (see replay-fixtures.ts). No
 * sandbox, no model, no credits. The reply is saved like any turn's, so a
 * reload shows it.
 *
 * 404 unless AGENT_REPLAY_ENABLED=1 on a non-production deployment.
 */
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { auth } from "@/lib/auth/server";
import { requireProjectAccess } from "@/lib/project-access";
import { enforce, identifierFor } from "@/lib/rate-limit";
import { isTerminalEvent, replayEvents, translatorFor } from "@/lib/agent/replay";
import {
  listReplayFixtures,
  loadReplayFixture,
  prepareReplayEvents,
  replayDelayMs,
  replayEnabled,
  replayFixtureFromPrompt,
} from "@/lib/agent/replay-fixtures";
import { ensureThreadSegment, noteTurnEnded, noteTurnStarted, resolveThread, setTitleIfEmpty } from "@/lib/agent/threads";
import { extractCurrentUserText, jsonError } from "@/lib/agent/turn-input";
import { assistantMessageIdForTurn, saveAssistantMessage, saveUserMessage } from "@/lib/agent/turn-persistence";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

export async function POST(req: Request) {
  if (!replayEnabled()) return jsonError(404, "Not found");
  const { userId } = await auth();
  if (!userId) return jsonError(401, "Unauthorized");
  const blocked = await enforce(identifierFor(userId, req), "agent");
  if (blocked) return blocked;

  const body = (await req.json().catch(() => null)) as
    | { messages?: UIMessage[]; projectId?: string; threadId?: string }
    | null;
  const messages = body?.messages;
  if (!body?.projectId || !Array.isArray(messages) || messages[messages.length - 1]?.role !== "user") {
    return jsonError(400, "projectId and a trailing user message are required");
  }
  const access = await requireProjectAccess(body.projectId, userId);
  if (!access) return jsonError(404, "Project not found");
  const thread = await resolveThread(access.project, userId, body.threadId);
  if (!thread) return jsonError(404, "Thread not found");

  const prompt = extractCurrentUserText(messages);
  const name = replayFixtureFromPrompt(prompt);
  const fixture = name ? loadReplayFixture(name) : null;
  if (!fixture) {
    return jsonError(400, `Unknown recording. Available: ${listReplayFixtures().join(", ") || "none"}.`);
  }

  const turnId = Math.random().toString(36).slice(2, 10);
  const events = prepareReplayEvents(fixture, turnId);
  const segmentId = await ensureThreadSegment(thread);
  await noteTurnStarted(thread.id).catch(() => {});
  await setTitleIfEmpty(thread, `Replay: ${fixture.name}`).catch(() => {});
  await saveUserMessage(thread.id, segmentId, messages[messages.length - 1], userId).catch(() => {});

  // Save first, from the same events, so the reply survives a closed tab.
  const ndjson = events.map((e) => JSON.stringify(e)).join("\n");
  const assembled = await replayEvents(ndjson, fixture.backend, turnId);
  if (assembled.message) await saveAssistantMessage(thread.id, segmentId, assembled.message).catch(() => {});
  await noteTurnEnded(thread.id, null).catch(() => {});

  const stream = createUIMessageStream<UIMessage>({
    execute: async ({ writer }) => {
      const translator = translatorFor(fixture.backend, writer, assistantMessageIdForTurn(turnId));
      try {
        for (const event of events) {
          await new Promise((resolve) => setTimeout(resolve, replayDelayMs(event)));
          translator.push(event as never);
          if (isTerminalEvent(event)) break;
        }
      } finally {
        translator.end({ turnOver: true });
      }
    },
    onError: (err) => (err instanceof Error ? err.message : String(err)),
  });
  return createUIMessageStreamResponse({ stream });
}
