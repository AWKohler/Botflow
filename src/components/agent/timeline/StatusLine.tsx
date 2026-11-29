'use client';

/**
 * The line under the transcript while an agent is busy. It says what is
 * actually happening: a startup step, a retry the agent is making by itself,
 * a compaction, or plain "Working…". Every state comes from a real signal
 * (see StartupPhase in src/lib/agent/stream-parts.ts), never from a timer.
 */
import { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { STARTUP_PHASE_LABEL, type AgentStatus, type StartupPhase } from '@/lib/agent/stream-parts';

function useCountdown(delayMs: number | null, key: string): number | null {
  const [left, setLeft] = useState<number | null>(delayMs === null ? null : Math.ceil(delayMs / 1000));
  useEffect(() => {
    if (delayMs === null) {
      setLeft(null);
      return;
    }
    const until = Date.now() + delayMs;
    const tick = () => setLeft(Math.max(0, Math.ceil((until - Date.now()) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
    // `key` restarts the countdown for each new retry notice.
  }, [delayMs, key]);
  return left;
}

export function StatusLine({
  status,
  preStreamPhase,
}: {
  /** The agent's own report, from the stream. */
  status: AgentStatus | null;
  /** What the server is doing before there is a stream. */
  preStreamPhase: StartupPhase | null;
}) {
  const retry = status?.state === 'retrying' ? status.retry : null;
  const seconds = useCountdown(retry?.delayMs ?? null, retry ? `${retry.attempt}:${retry.reason}` : '');

  let text = 'Working…';
  if (retry) {
    const attempt = retry.maxAttempts ? `${retry.attempt} of ${retry.maxAttempts}` : `attempt ${retry.attempt}`;
    text = `Retrying (${attempt}): ${retry.reason}${seconds && seconds > 0 ? `, next try in ${seconds}s` : ''}`;
  } else if (status?.state === 'compacting') {
    text = 'Compacting the conversation…';
  } else if (status?.state === 'starting') {
    text = `${STARTUP_PHASE_LABEL[status.phase]}…`;
  } else if (!status && preStreamPhase) {
    text = `${STARTUP_PHASE_LABEL[preStreamPhase]}…`;
  }

  return (
    <div className="flex items-center gap-2 px-1 py-2" role="status" aria-live="polite">
      <Loader2 size={14} className="shrink-0 animate-spin text-muted" />
      <span className="text-[13px] text-muted">{text}</span>
    </div>
  );
}
