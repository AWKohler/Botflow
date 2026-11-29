"use client";

import { useEffect, useState } from "react";
import type { UIMessage } from "ai";
import { AgentPanel } from "@/components/agent/AgentPanel";
import { Banner, BannerAction } from "@/components/agent/banners/Banner";
import { FailureBanner } from "@/components/agent/banners/FailureBanner";
import { QueueList } from "@/components/agent/composer/QueueList";
import { MessageTimeline } from "@/components/agent/timeline/MessageTimeline";
import { StatusLine } from "@/components/agent/timeline/StatusLine";
import type { AgentFailure } from "@/lib/agent/failures";
import { DEFAULT_MODEL_ID } from "@/lib/agent/models";
import { FAILURE_PART, type FailurePartData } from "@/lib/agent/stream-parts";

export interface HarnessTurn {
  title: string;
  messages: UIMessage[];
}

function failureOf(messages: UIMessage[]): AgentFailure | null {
  const last = messages[messages.length - 1];
  const part = last?.parts.find((p) => p.type === FAILURE_PART) as { data?: FailurePartData } | undefined;
  return part?.data?.failure ?? null;
}

function Column({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="w-[384px] shrink-0">
      <h2 className="mb-2 text-xs font-medium text-muted">{title}</h2>
      <div className="space-y-3 rounded-xl border border-border bg-surface p-2.5 text-sm text-fg">{children}</div>
    </section>
  );
}

const noop = () => {};

const THREAD_ID = "00000000-0000-4000-8000-000000000001";

/**
 * The real agent panel, with every request it makes answered locally: one
 * thread whose history is a recorded turn, and sends answered by the dev
 * stream route. Nothing reaches a database, a sandbox or a model.
 */
function PanelPreview({ history }: { history: UIMessage[] }) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const real = window.fetch.bind(window);
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    const now = new Date().toISOString();
    const thread = {
      id: THREAD_ID, title: "Dark-mode toggle", model: DEFAULT_MODEL_ID, status: "idle", unread: false, createdBy: "me",
      archived: false, createdAt: now, updatedAt: now, lastTurnEndedAt: null, liveTurnId: null, liveBackend: null,
      liveTurnUserId: null, queued: 0,
    };
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const path = url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
      const method = (init?.method ?? "GET").toUpperCase();
      if (!path.startsWith("/api/")) return real(input, init);
      if (path === "/api/projects/dev/threads" && method === "GET") {
        return json({ threads: [thread], viewers: {}, people: {}, me: "me", queue: [], undo: null });
      }
      if (path === "/api/chat" && method === "GET") {
        return json({ threadId: THREAD_ID, model: DEFAULT_MODEL_ID, currentSegmentId: "seg", messages: history.map((m) => ({ ...m, segmentId: "seg" })) });
      }
      if (path === "/api/projects/dev") return json({ name: "Demo project" });
      if (path === "/api/usage/credits") return json({ pct: 37, tier: "pro" });
      if (path === "/api/user-settings") return json({});
      if (path === "/api/agent/claude-code/turn-status") return json({ ok: true, active: false, startupPhase: "sandbox" });
      if (path.startsWith("/api/agent/") && method === "POST") return real("/dev/agent-timeline/stream", { method: "POST" });
      if (method !== "GET") return json({ ok: true });
      return json({ error: "Not found" }, 404);
    };
    setReady(true);
    return () => {
      window.fetch = real;
    };
  }, [history]);
  return (
    <section className="w-[384px] shrink-0">
      <h2 className="mb-2 text-xs font-medium text-muted">The whole panel (requests answered locally)</h2>
      <div className="h-[900px] overflow-hidden rounded-xl border border-border">
        {ready && <AgentPanel projectId="dev" platform="sandboxed-web" className="h-full" />}
      </div>
    </section>
  );
}

export function AgentTimelineHarness({ turns, resetAt }: { turns: HarnessTurn[]; resetAt: string }) {
  return (
    <div className="min-h-screen bg-elevated p-6">
      <p className="mb-4 text-xs text-muted">
        /dev/agent-timeline — recorded and synthetic turns through the real translators and components. Each column is
        the width of the agent panel.
      </p>
      <div className="flex flex-wrap items-start gap-6">
        <PanelPreview history={turns[1]?.messages ?? []} />
        {turns.map((turn) => {
          const failure = failureOf(turn.messages);
          return (
            <Column key={turn.title} title={turn.title}>
              <MessageTimeline
                messages={turn.messages}
                projectId="dev"
                currentSegmentId={null}
                segmentOf={() => undefined}
                me="me"
                people={{}}
                busy={false}
                progress={{}}
                onOpenImage={noop}
                undo={{ undoingTurnId: null, disabledReason: null, onUndo: noop }}
              />
              {failure && failure.class !== "stopped" && (
                <FailureBanner
                  failure={failure}
                  resumeAt={null}
                  onRetry={noop}
                  onResumeAtReset={noop}
                  onNewChat={noop}
                  onOpenSettings={noop}
                  onDismiss={noop}
                />
              )}
            </Column>
          );
        })}

        <Column title="Status line, banners and queue states">
          <StatusLine status={null} preStreamPhase="sandbox" />
          <StatusLine status={{ state: "starting", phase: "model" }} preStreamPhase={null} />
          <StatusLine
            status={{ state: "retrying", retry: { attempt: 2, maxAttempts: 10, delayMs: 8000, reason: "rate limited" } }}
            preStreamPhase={null}
          />
          <StatusLine status={{ state: "compacting" }} preStreamPhase={null} />
          <StatusLine status={null} preStreamPhase={null} />
          <Banner
            tone="info"
            title="Turn undone. The project's files are back to how they were before it."
            actions={<BannerAction onClick={noop}>Redo</BannerAction>}
          >
            “Make the header louder”
          </Banner>
          <Banner
            tone="warning"
            title="The agent may have stopped early."
            actions={<BannerAction onClick={noop}>Ask it to continue</BannerAction>}
            onDismiss={noop}
          />
          <FailureBanner
            failure={{ class: "context_overflow", message: "This conversation is too long for the model. Start a new chat to continue.", retryable: false }}
            resumeAt={null}
            onRetry={noop}
            onResumeAtReset={noop}
            onNewChat={noop}
            onOpenSettings={noop}
            onDismiss={noop}
          />
          <div className="rounded-xl border border-border bg-bg">
            <QueueList
              queue={[
                { id: "q1", userId: "me", text: "Then add tests", hasImages: false, status: "queued", error: null, createdAt: "", notBefore: null },
                { id: "q2", userId: "me", text: "continue", hasImages: false, status: "queued", error: null, createdAt: "", notBefore: resetAt },
                { id: "q3", userId: "sam", text: "Also fix the footer", hasImages: false, status: "queued", error: null, createdAt: "", notBefore: null },
              ]}
              steers={[{ id: "s1", text: "Use the blue from the logo" }]}
              people={{ sam: { name: "Sam Lee", initials: "SL" } as never }}
              me="me"
              canSendNow
              onRemove={noop}
              onSendNow={noop}
            />
          </div>
        </Column>
      </div>
    </div>
  );
}
