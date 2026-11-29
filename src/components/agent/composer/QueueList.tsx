'use client';

/**
 * Messages waiting for this thread's agent, above the composer. The queue is
 * shared by every project member. Three kinds of row:
 *   - queued: starts when the running turn ends;
 *   - held: starts by itself at a set time (a usage limit's reset);
 *   - sent into the turn: on its way to the running agent, which reads it at
 *     its next step.
 */
import { Clock, CornerDownRight, ListPlus, Loader2, X as IconX, Zap } from 'lucide-react';
import type { QueueItemSummary, ThreadPerson } from '../ThreadsSheet';
import { formatResetTime } from '../banners/FailureBanner';

export interface PendingSteer {
  id: string;
  text: string;
}

export function QueueList({
  queue,
  steers,
  people,
  me,
  canSendNow,
  onRemove,
  onSendNow,
}: {
  queue: QueueItemSummary[];
  /** Messages sent into the running turn that the agent has not read yet. */
  steers: PendingSteer[];
  people: Record<string, ThreadPerson>;
  me: string | null;
  /** The running agent accepts messages mid-turn from this user. */
  canSendNow: boolean;
  onRemove: (queueId: string) => void;
  /** Deliver a queued message into the running turn instead of after it. */
  onSendNow: (item: QueueItemSummary) => void;
}) {
  if (queue.length === 0 && steers.length === 0) return null;
  return (
    <div className="space-y-1 border-b border-border px-3 py-2">
      {steers.map((steer) => (
        <div key={steer.id} className="flex items-center gap-2 text-xs">
          <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-soft text-fg" title="Sent to the running agent">
            <CornerDownRight size={9} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            <span className="text-muted">Sent, waiting for the agent to read it</span>{' '}
            <span className="text-fg/90">{steer.text}</span>
          </span>
          <Loader2 size={11} className="shrink-0 animate-spin text-muted" />
        </div>
      ))}
      {queue.map((q) => {
        const author = people[q.userId];
        const mine = q.userId === me;
        const held = Boolean(q.notBefore);
        return (
          <div key={q.id} className="flex items-center gap-2 text-xs">
            <span
              className="flex size-4 shrink-0 items-center justify-center rounded-full bg-soft text-[11px] font-semibold text-fg"
              title={mine ? 'You' : author?.name}
            >
              {held ? <Clock size={9} /> : mine ? <ListPlus size={9} /> : (author?.initials ?? '?')}
            </span>
            <span className="min-w-0 flex-1 truncate">
              {q.status === 'failed' ? (
                <span className="text-danger">Couldn&apos;t start: {q.error ?? 'unknown error'}</span>
              ) : held ? (
                <span className="text-muted">Resumes {formatResetTime(q.notBefore!)}</span>
              ) : (
                <>
                  <span className="text-muted">{q.status === 'claimed' ? 'Starting…' : 'Queued'}</span>{' '}
                  <span className="text-fg/90">{q.text || (q.hasImages ? 'Image' : '')}</span>
                </>
              )}
            </span>
            {canSendNow && mine && q.status === 'queued' && !held && !q.hasImages && q.text && (
              <button
                type="button"
                onClick={() => onSendNow(q)}
                className="flex h-5 shrink-0 items-center gap-1 rounded-full px-1.5 text-[11px] font-medium text-muted transition-colors hover:bg-soft hover:text-fg"
                title="Send it to the agent now, without waiting for the turn to end"
              >
                <Zap size={10} />
                Send now
              </button>
            )}
            {q.status !== 'claimed' && (
              <button
                type="button"
                onClick={() => onRemove(q.id)}
                className="flex size-5 shrink-0 items-center justify-center rounded-full text-muted transition-colors hover:bg-soft hover:text-fg"
                title={held ? 'Cancel the resume' : 'Remove from queue'}
                aria-label={held ? 'Cancel the resume' : 'Remove from queue'}
              >
                <IconX size={11} />
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
