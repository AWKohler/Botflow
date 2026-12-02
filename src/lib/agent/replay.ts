/**
 * Replay a recorded turn through the real translator.
 *
 * A recording is the NDJSON event file a bridge wrote during a real turn.
 * Replaying it exercises exactly the code a live turn runs (translator,
 * work items, failure classification, the AI SDK message assembly) with no
 * sandbox and no model. Three users:
 *
 *   - tests (`replay-fixtures.test.ts`) assert on the assembled message;
 *   - `scripts/agent-fixture.ts show` prints it;
 *   - the Replay backend (`/api/agent/replay`) streams it to the panel at a
 *     human pace, for UI work, screenshots and canaries.
 */
import { createUIMessageStream, readUIMessageStream, type UIMessage, type UIMessageChunk, type UIMessageStreamWriter } from "ai";
import type { AgentBackend } from "./backend-resolution";
import { createTranslator, type BridgeEvent } from "./claude-code/translator";
import { createOpenCodeTranslator, type OpenCodeBridgeEvent } from "./opencode/translator";
import { createCodexTranslator, type CodexBridgeEvent } from "./codex/translator";
import type { TranslatorEndOptions } from "./translator-core";

type AnyBridgeEvent = BridgeEvent | OpenCodeBridgeEvent | CodexBridgeEvent;

export interface Translator {
  push: (event: AnyBridgeEvent) => void;
  end: (opts?: TranslatorEndOptions) => void;
}

/** The translator for a backend, behind one type. */
export function translatorFor(
  backend: AgentBackend,
  writer: UIMessageStreamWriter,
  messageId: string,
): Translator {
  if (backend === "codex") return createCodexTranslator(writer, { messageId }) as Translator;
  return (backend === "opencode"
    ? createOpenCodeTranslator(writer, { messageId })
    : createTranslator(writer, { messageId })) as Translator;
}

/** Parse an event file. Torn lines (a killed bridge's last write) are skipped. */
export function parseEventLines(ndjson: string): AnyBridgeEvent[] {
  const events: AnyBridgeEvent[] = [];
  for (const line of ndjson.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as AnyBridgeEvent);
    } catch {
      /* torn final line */
    }
  }
  return events;
}

/** Whether an event ends the turn; readers stop after it. */
export function isTerminalEvent(event: { type: string }): boolean {
  return event.type === "end_turn" || event.type === "error";
}

/**
 * Translate a whole recording at once. Returns every chunk written and the
 * assistant message they assemble into.
 */
export async function replayEvents(
  ndjson: string,
  backend: AgentBackend,
  turnId: string,
): Promise<{ chunks: UIMessageChunk[]; message: UIMessage | null }> {
  const chunks: UIMessageChunk[] = [];
  const stream = createUIMessageStream<UIMessage>({
    execute: ({ writer }) => {
      const recording: UIMessageStreamWriter = {
        ...writer,
        write: (chunk) => {
          chunks.push(chunk as UIMessageChunk);
          writer.write(chunk);
        },
      };
      const translator = translatorFor(backend, recording, `turn-${turnId}`);
      try {
        for (const event of parseEventLines(ndjson)) {
          translator.push(event);
          if (isTerminalEvent(event)) break;
        }
      } finally {
        translator.end({ turnOver: true });
      }
    },
  });
  let message: UIMessage | null = null;
  for await (const snapshot of readUIMessageStream<UIMessage>({ stream })) message = snapshot;
  return { chunks, message };
}
