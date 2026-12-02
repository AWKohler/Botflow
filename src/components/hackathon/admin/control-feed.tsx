'use client';

/**
 * What is said and what happens: the announcement contestants see in their
 * editor, and the feed of everything going on, newest first.
 */
import { useState, type FormEvent, type ReactNode } from 'react';
import {
  Bot,
  CircleDot,
  FolderPlus,
  Megaphone,
  Send,
  SlidersHorizontal,
  Timer,
  Trophy,
  UserMinus,
  UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TextArea } from '@/components/ui/field';
import { cn } from '@/lib/utils';
import type { AdminEvent, AdminHackathon } from '@/lib/hackathon/admin-types';
import { HACKATHON_STATUSES, STATUS_LABEL, type HackathonStatus } from '@/lib/hackathon/shared';
import { adminApi, fmtAgo } from './data';
import { Panel, Spinner, excerpt, fmtTime, str, useRun } from './parts';

/* ------------------------------ announcements ------------------------------ */

const ANNOUNCE_MAX = 280;

export function AnnounceCard({
  hackathonId,
  hackathon,
  now,
  refresh,
}: {
  hackathonId: string;
  hackathon: AdminHackathon;
  now: number;
  refresh: () => Promise<void>;
}) {
  const { busy, error, run } = useRun(refresh);
  const [text, setText] = useState('');
  const current = hackathon.announcement;
  const currentAt = current ? Date.parse(current.at) : Number.NaN;
  const trimmed = text.trim();

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed || busy) return;
    const sent = await run('announce', () =>
      adminApi(`/${hackathonId}/control`, { method: 'POST', body: { action: 'announce', text: trimmed } }),
    );
    if (sent) setText('');
  };

  return (
    <Panel title="Announcement" description="Contestants see it in their editor until you clear it or send another.">
      {current ? (
        <div className="mb-4 rounded-lg border border-info-border bg-info-soft px-3 py-2.5">
          <div className="flex items-center justify-between gap-3">
            <span className="text-[11px] font-medium uppercase tracking-wider text-info">Showing now</span>
            <span className="text-xs tabular-nums text-muted">
              {Number.isFinite(currentAt) ? `${fmtTime(currentAt)} · ${fmtAgo(currentAt, now)}` : ''}
            </span>
          </div>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-fg">{current.text}</p>
          <div className="mt-2 flex justify-end">
            <Button
              variant="outline"
              size="xs"
              disabled={busy !== null}
              onClick={() =>
                void run('clear', () => adminApi(`/${hackathonId}/control`, { method: 'POST', body: { action: 'clear_announcement' } }))
              }
            >
              {busy === 'clear' && <Spinner />}
              Clear
            </Button>
          </div>
        </div>
      ) : (
        <p className="mb-4 rounded-lg border border-dashed border-border px-3 py-2.5 text-[13px] text-muted">Nothing is showing right now.</p>
      )}

      <form onSubmit={send}>
        <label htmlFor="hk-announce" className="sr-only">
          New announcement
        </label>
        <TextArea
          id="hk-announce"
          value={text}
          maxLength={ANNOUNCE_MAX}
          rows={3}
          placeholder="Thirty minutes left. Start wrapping up."
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
          }}
        />
        <div className="mt-2 flex items-center justify-between gap-3">
          <span className={cn('text-xs tabular-nums', text.length >= ANNOUNCE_MAX ? 'text-warning' : 'text-muted')}>
            {text.length} / {ANNOUNCE_MAX}
          </span>
          <Button type="submit" size="sm" disabled={!trimmed || busy !== null}>
            {busy === 'announce' ? <Spinner /> : <Send aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />}
            {current ? 'Replace' : 'Announce'}
          </Button>
        </div>
      </form>

      {error && (
        <Notice tone="danger" role="alert" className="mt-3">
          {error}
        </Notice>
      )}
    </Panel>
  );
}

/* ---------------------------------- feed ----------------------------------- */

interface Line {
  icon: LucideIcon;
  text: ReactNode;
  /** A quoted excerpt under the sentence (a prompt, an announcement). */
  quote?: string;
}

const Name = ({ children }: { children: ReactNode }) => <span className="font-medium text-fg">{children}</span>;

function statusLine(data: Record<string, unknown>): string {
  const status = str(data.status);
  const detail = str(data.detail);
  // "+5 min" / "-10 min": time was added or removed.
  if (/^[+-]\d/.test(detail)) {
    const amount = detail.replace('-', '−');
    if (status === 'paused') return `Time changed while paused: ${amount}.`;
    return `Time changed: ${amount}.`;
  }
  if (status === 'open') return 'Lobby opened.';
  if (status === 'live') return detail === 'resumed' ? 'Clock resumed.' : 'Clock started.';
  if (status === 'paused') return 'Paused.';
  if (status === 'ended') return detail === 'submissions reopened' ? 'Submissions reopened.' : "Time's up. The clock stopped.";
  if (status === 'judging') return 'Judging started. Submissions are locked.';
  if (status === 'complete') return 'Results announced.';
  const label = (HACKATHON_STATUSES as readonly string[]).includes(status) ? STATUS_LABEL[status as HackathonStatus] : status;
  return [label || 'Status changed', detail].filter(Boolean).join(': ') + '.';
}

/** One feed entry as a sentence. Anything this doesn't know still gets a line. */
function describe(event: AdminEvent): Line {
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  const who = <Name>{event.who || 'A contestant'}</Name>;
  switch (event.type) {
    case 'joined':
      return { icon: UserPlus, text: <>{who} joined.</> };
    case 'project_created': {
      const name = str(data.name);
      return { icon: FolderPlus, text: name ? <>{who} started a project, <Name>{name}</Name>.</> : <>{who} started a project.</> };
    }
    case 'turn_started': {
      const model = str(data.model);
      const project = str(data.projectName);
      return {
        icon: Bot,
        text: (
          <>
            {who} asked {model ? <Name>{model}</Name> : 'the agent'}
            {project ? <> in <Name>{project}</Name></> : null}.
          </>
        ),
        quote: excerpt(str(data.prompt), 140) || undefined,
      };
    }
    case 'submitted': {
      const name = str(data.name);
      return { icon: Trophy, text: name ? <>{who} submitted <Name>{name}</Name>.</> : <>{who} chose a submission.</> };
    }
    case 'status':
      return { icon: Timer, text: statusLine(data) };
    case 'announcement':
      return { icon: Megaphone, text: 'You sent an announcement.', quote: excerpt(str(data.text), 200) || undefined };
    case 'model_changed': {
      const label = <Name>{str(data.label) || 'A model'}</Name>;
      const change = str(data.change);
      if (change === 'on') return { icon: SlidersHorizontal, text: <>{label} was switched on.</> };
      if (change === 'off') return { icon: SlidersHorizontal, text: <>{label} was switched off.</> };
      if (change === 'swapped') return { icon: SlidersHorizontal, text: <>{label} was swapped to a different model behind the name.</> };
      return { icon: SlidersHorizontal, text: <>{label} was changed.</> };
    }
    case 'removed':
      return { icon: UserMinus, text: <>{who} was removed from the hackathon.</> };
    default: {
      const what = String(event.type ?? '').replace(/[_-]+/g, ' ').trim() || 'Something happened';
      return {
        icon: CircleDot,
        text: event.who ? <>{who}: {what}.</> : `${what.charAt(0).toUpperCase()}${what.slice(1)}.`,
      };
    }
  }
}

export function ActivityFeed({ events, now, loading }: { events: AdminEvent[] | null | undefined; now: number; loading: boolean }) {
  const list = [...(events ?? [])].sort((a, b) => b.at - a.at).slice(0, 80);
  return (
    <Panel title="Activity" description="Everything that happens, newest first.">
      {loading ? (
        <p className="flex items-center gap-2 py-6 text-[13px] text-muted" role="status">
          <Spinner /> Loading activity…
        </p>
      ) : list.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-6 text-center text-[13px] text-muted">
          Nothing yet. Joins, prompts, submissions and your own changes show up here.
        </p>
      ) : (
        <ol className="-mr-2 max-h-[30rem] space-y-0.5 overflow-y-auto overscroll-contain pr-2">
          {list.map((event) => {
            const line = describe(event);
            return (
              <li key={event.id} className="flex gap-3 rounded-lg px-1 py-2">
                <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-border bg-elevated text-muted">
                  <line.icon aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <p className="min-w-0 break-words text-[13px] leading-relaxed text-muted">{line.text}</p>
                    <time
                      dateTime={Number.isFinite(event.at) ? new Date(event.at).toISOString() : undefined}
                      title={fmtTime(event.at)}
                      className="shrink-0 whitespace-nowrap text-xs tabular-nums text-subtle"
                    >
                      {fmtAgo(event.at, now)}
                    </time>
                  </div>
                  {line.quote && (
                    <p className="mt-0.5 break-words border-l-2 border-border-strong pl-2 text-[13px] leading-relaxed text-fg">
                      “{line.quote}”
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </Panel>
  );
}
