import type { UIMessage } from "ai";
import type { Project } from "@/db/schema";
import type { Thread } from "../threads";
import type { HackathonTurn } from "@/lib/hackathon/turn";

/** Everything a turn starter needs, already authenticated and authorized. */
export interface TurnStartContext {
  /** The user the turn runs as: their credentials, tier, and attribution. */
  userId: string;
  projectId: string;
  /** Normalized project platform (a sandbox platform). */
  platform: string;
  /** The thread's current-segment conversation, ending with the new user message. */
  messages: UIMessage[];
  project: Project;
  thread: Thread;
  /** Origin the sandbox calls back to (tool callbacks, LLM proxy, turn-finished). */
  origin: string;
  /** Routing reason the client showed the user. When the server's own
   *  derivation would quietly move the turn off the user's ChatGPT plan
   *  (shared project), it refuses unless the client already showed that.
   *  Absent on server-started (queued) turns, which therefore refuse too. */
  expectedRoutingReason?: string;
  /**
   * Set (only by startAgentTurn) when the turn runs on a hackathon's lineup
   * entry: the entry decides the model and who pays, and the starter skips
   * everything about the user's own credentials, tier and credits.
   */
  hackathon?: HackathonTurn;
}

export type TurnStartResult =
  | {
      ok: true;
      turnId: string;
      threadId: string;
      /** Build the live UIMessage stream response. Only the agent route calls
       *  this; a server-started turn leaves the detached bridge running. */
      toResponse: () => Response;
    }
  | { ok: false; response: Response };
