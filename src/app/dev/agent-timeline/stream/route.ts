/**
 * Dev-only: stream a synthetic turn through the real translator, paced like
 * a live one, with no sign-in. The /dev/agent-timeline harness points the
 * real agent panel at it. 404s outside development.
 */
import { createUIMessageStream, createUIMessageStreamResponse, type UIMessage } from "ai";
import { isTerminalEvent, translatorFor } from "@/lib/agent/replay";
import { prepareReplayEvents, replayDelayMs } from "@/lib/agent/replay-fixtures";
import { claudeRichTurn } from "@/lib/agent/__fixtures__/synthetic";

export const dynamic = "force-dynamic";

export async function POST() {
  if (process.env.NODE_ENV !== "development") return new Response("Not found", { status: 404 });
  const turnId = Math.random().toString(36).slice(2, 10);
  const events = prepareReplayEvents({ name: "synthetic", backend: "claude-code", events: claudeRichTurn() }, turnId);
  const stream = createUIMessageStream<UIMessage>({
    execute: async ({ writer }) => {
      const translator = translatorFor("claude-code", writer, `turn-${turnId}`);
      try {
        for (const event of events) {
          await new Promise((resolve) => setTimeout(resolve, replayDelayMs(event) * 2));
          translator.push(event as never);
          if (isTerminalEvent(event)) break;
        }
      } finally {
        translator.end({ turnOver: true });
      }
    },
  });
  return createUIMessageStreamResponse({ stream });
}
