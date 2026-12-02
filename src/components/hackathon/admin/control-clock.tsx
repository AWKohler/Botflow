'use client';

/**
 * The clock and the buttons that move a hackathon through its life. Which
 * buttons show depends on the status in force; the server has the last word
 * and its refusal is shown as it is.
 */
import { useState, type ReactNode } from 'react';
import { DoorOpen, Gavel, Megaphone, Minus, Pause, Play, Plus, RotateCcw, Square, Undo2 } from 'lucide-react';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { TextInput } from '@/components/ui/field';
import { cn } from '@/lib/utils';
import type { AdminHackathon } from '@/lib/hackathon/admin-types';
import { STATUS_LABEL, formatCountdown, hackathonClock, type HackathonClock, type HackathonStatus } from '@/lib/hackathon/shared';
import { adminApi } from './data';
import { STATUS_TONE } from './dashboard';
import { ConfirmDialog, Spinner, fmtLength, fmtTime, useRun } from './parts';

const FINAL_STRETCH_MS = 5 * 60_000;

function statusSentence(h: AdminHackathon, clock: HackathonClock, contestants: number | null): string {
  const people = contestants == null ? 'Contestants' : contestants === 1 ? '1 contestant' : `${contestants} contestants`;
  switch (clock.status) {
    case 'draft':
      return "Setting up. Contestants can't see this hackathon or join it until you open the lobby.";
    case 'open':
      return contestants
        ? `The lobby is open with ${people.toLowerCase()} in. The clock starts when you start it.`
        : 'The lobby is open. Contestants can join with the code; the clock starts when you start it.';
    case 'live':
      if (clock.remainingMs <= FINAL_STRETCH_MS) return `Final minutes. The clock stops at ${fmtTime(clock.endsAt)}.`;
      return `The clock is running. ${people} can build until ${fmtTime(clock.endsAt)}.`;
    case 'paused':
      return "Paused. The clock is frozen and the hackathon's models are off until you resume.";
    case 'ended':
      return "Time's up. Contestants are choosing which project to submit.";
    case 'judging':
      return 'Judging. Submissions are locked while you score them.';
    case 'complete':
      return 'Results are announced. Contestants see each award once you reveal it on the Judging tab.';
  }
}

type Confirm = 'start' | 'end' | null;

export function ControlClock({
  hackathonId,
  hackathon,
  now,
  contestants,
  refresh,
}: {
  hackathonId: string;
  hackathon: AdminHackathon;
  /** Server time, ticking. */
  now: number;
  /** Active contestants; null until the board has loaded. */
  contestants: number | null;
  refresh: () => Promise<void>;
}) {
  const clock = hackathonClock(hackathon, now);
  const status = clock.status;
  const { busy, error, run, clearError } = useRun(refresh);
  const [confirm, setConfirm] = useState<Confirm>(null);

  const control = (key: string, body: Record<string, unknown>) =>
    run(key, () => adminApi(`/${hackathonId}/control`, { method: 'POST', body }));
  const extend = (minutes: number) => control(`extend:${minutes}`, { action: 'extend', minutes });
  const working = busy !== null;

  const act = (key: string, action: string, label: string, icon: ReactNode, variant: 'default' | 'outline' | 'ghost' = 'outline') => (
    <Button key={key} variant={variant} disabled={working} onClick={() => void control(key, { action })}>
      {busy === key ? <Spinner /> : icon}
      {label}
    </Button>
  );
  const quick = (minutes: number) => (
    <Button key={minutes} variant="outline" disabled={working} onClick={() => void extend(minutes)} aria-label={`${minutes > 0 ? 'Add' : 'Remove'} ${Math.abs(minutes)} minutes`}>
      {busy === `extend:${minutes}` ? <Spinner /> : null}
      {minutes > 0 ? '+' : '−'}
      {Math.abs(minutes)} min
    </Button>
  );
  const icon = 'h-4 w-4';

  const startButton = (
    <Button key="start" disabled={working} onClick={() => setConfirm('start')}>
      {busy === 'start' ? <Spinner /> : <Play aria-hidden className={icon} strokeWidth={2} />}
      Start the clock
    </Button>
  );
  const endButton = (
    <Button key="end" variant="danger-outline" disabled={working} onClick={() => setConfirm('end')} className="sm:ml-auto">
      {busy === 'end' ? <Spinner /> : <Square aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />}
      End now
    </Button>
  );

  const actions: Record<HackathonStatus, ReactNode> = {
    draft: (
      <>
        {act('open', 'open', 'Open the lobby', <DoorOpen aria-hidden className={icon} strokeWidth={1.75} />, 'default')}
        {startButton}
      </>
    ),
    open: (
      <>
        {startButton}
        {act('back_to_draft', 'back_to_draft', 'Back to draft', <Undo2 aria-hidden className={icon} strokeWidth={1.75} />)}
      </>
    ),
    live: (
      <>
        {act('pause', 'pause', 'Pause', <Pause aria-hidden className={icon} strokeWidth={2} />, 'default')}
        {quick(5)}
        {quick(15)}
        {quick(-5)}
        {endButton}
      </>
    ),
    paused: (
      <>
        {act('resume', 'resume', 'Resume', <Play aria-hidden className={icon} strokeWidth={2} />, 'default')}
        {quick(5)}
        {quick(15)}
        {quick(-5)}
        {endButton}
      </>
    ),
    ended: (
      <>
        {act('judging', 'judging', 'Start judging', <Gavel aria-hidden className={icon} strokeWidth={1.75} />, 'default')}
        {quick(5)}
        {quick(15)}
      </>
    ),
    judging: (
      <>
        {act('complete', 'complete', 'Announce results', <Megaphone aria-hidden className={icon} strokeWidth={1.75} />, 'default')}
        {act('reopen_submissions', 'reopen_submissions', 'Reopen submissions', <RotateCcw aria-hidden className={icon} strokeWidth={1.75} />)}
      </>
    ),
    complete: <>{act('reopen', 'reopen', 'Back to judging', <Undo2 aria-hidden className={icon} strokeWidth={1.75} />)}</>,
  };

  const canAdjust = status === 'live' || status === 'paused' || status === 'ended';
  const finalStretch = status === 'live' && clock.remainingMs <= FINAL_STRETCH_MS;
  const percent = Math.round(clock.progress * 100);

  return (
    <Card className="flex h-full flex-col p-5 sm:p-6">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
        <span className="text-xs text-muted">
          {status === 'draft' || status === 'open'
            ? `${fmtLength(hackathon.durationMinutes)} to build`
            : [
                hackathon.startedAt ? `Started ${fmtTime(hackathon.startedAt)}` : '',
                clock.running && clock.endsAt ? `ends ${fmtTime(clock.endsAt)}` : '',
                `${fmtLength(hackathon.durationMinutes)} window`,
              ]
                .filter(Boolean)
                .join(' · ')}
        </span>
      </div>

      <div className="mt-4 flex flex-wrap items-end gap-x-4 gap-y-1">
        <div
          role="timer"
          aria-label={`Time left: ${formatCountdown(clock.remainingMs)}`}
          className={cn(
            'font-mono text-[clamp(3.25rem,13vw,6rem)] font-semibold leading-none tracking-tight tabular-nums',
            status === 'paused' ? 'text-muted' : 'text-fg',
          )}
        >
          {formatCountdown(clock.remainingMs)}
        </div>
        <div className="pb-1.5 text-sm text-muted">
          {status === 'draft' || status === 'open' ? 'on the clock' : status === 'paused' ? 'left, paused' : 'left'}
          {finalStretch && (
            <Badge tone="warning" className="ml-2 align-middle">
              Final minutes
            </Badge>
          )}
        </div>
      </div>

      <div className="mt-5">
        <div
          role="progressbar"
          aria-label="Build window"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-valuetext={`${percent}% of the build window used`}
          className="h-2.5 overflow-hidden rounded-full bg-soft"
        >
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-1000 ease-linear',
              status === 'paused' ? 'bg-muted/50' : finalStretch ? 'bg-warning-solid' : 'bg-accent',
            )}
            style={{ width: `${clock.progress * 100}%` }}
          />
        </div>
        <div className="mt-1.5 flex justify-between text-xs tabular-nums text-muted">
          <span>{percent}% used</span>
          <span>{formatCountdown(Math.max(0, clock.totalMs - clock.remainingMs))} elapsed</span>
        </div>
      </div>

      <p className="mt-4 text-sm leading-relaxed text-fg" aria-live="polite">
        {statusSentence(hackathon, clock, contestants)}
      </p>

      <div className="mt-auto pt-5">
        <div className="flex flex-wrap items-center gap-2">{actions[status]}</div>

        {canAdjust && (
          <MinutesControl
            key={status === 'ended' ? 'ended' : 'running'}
            disabled={working}
            busyKey={busy}
            allowRemove={status !== 'ended'}
            onExtend={extend}
          />
        )}
        {status === 'ended' && (
          <p className="mt-2 text-xs leading-relaxed text-muted">Adding time restarts the clock, and contestants can build again.</p>
        )}

        {error && (
          <Notice tone="danger" role="alert" className="mt-3 flex items-start justify-between gap-3">
            <span>{error}</span>
            <button type="button" onClick={clearError} className="shrink-0 font-medium underline underline-offset-2">
              Dismiss
            </button>
          </Notice>
        )}
      </div>

      <ConfirmDialog
        open={confirm === 'start'}
        onClose={() => setConfirm(null)}
        title="Start the clock?"
        confirmLabel="Start the clock"
        busy={busy === 'start'}
        onConfirm={async () => {
          await control('start', { action: 'start' });
          setConfirm(null);
        }}
      >
        <p>
          The {fmtLength(hackathon.durationMinutes)} build window begins now
          {contestants ? ` for ${contestants === 1 ? '1 contestant' : `${contestants} contestants`}` : ''}, and the
          hackathon&apos;s models switch on.
        </p>
        <p>You can pause, and add or remove time, but you can&apos;t go back to the lobby.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={confirm === 'end'}
        onClose={() => setConfirm(null)}
        title="End the hackathon now?"
        confirmLabel="End now"
        danger
        busy={busy === 'end'}
        onConfirm={async () => {
          await control('end', { action: 'end' });
          setConfirm(null);
        }}
      >
        <p>
          The clock stops with {formatCountdown(clock.remainingMs)} left, the hackathon&apos;s models switch off, and
          contestants are asked to choose a project to submit.
        </p>
        <p>If you change your mind, adding time restarts the clock.</p>
      </ConfirmDialog>
    </Card>
  );
}

/** Add or remove any number of minutes. */
function MinutesControl({
  disabled,
  busyKey,
  allowRemove,
  onExtend,
}: {
  disabled: boolean;
  busyKey: string | null;
  allowRemove: boolean;
  onExtend: (minutes: number) => Promise<boolean>;
}) {
  const [text, setText] = useState('');
  const minutes = /^\d{1,4}$/.test(text.trim()) ? Number(text.trim()) : Number.NaN;
  const valid = Number.isFinite(minutes) && minutes >= 1 && minutes <= 24 * 60;
  const apply = async (sign: 1 | -1) => {
    if (!valid) return;
    if (await onExtend(sign * minutes)) setText('');
  };
  return (
    <form
      className="mt-3 flex flex-wrap items-center gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        void apply(1);
      }}
    >
      <label htmlFor="hk-custom-minutes" className="text-[13px] text-muted">
        Other amount
      </label>
      <div className="relative w-28">
        <TextInput
          id="hk-custom-minutes"
          inputMode="numeric"
          value={text}
          maxLength={4}
          placeholder="10"
          className="pr-10 tabular-nums"
          aria-describedby={text && !valid ? 'hk-custom-minutes-error' : undefined}
          aria-invalid={text && !valid ? true : undefined}
          onChange={(e) => setText(e.target.value.replace(/[^\d]/g, ''))}
        />
        <span aria-hidden className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">
          min
        </span>
      </div>
      <Button type="submit" variant="outline" size="sm" disabled={disabled || !valid}>
        {busyKey === `extend:${minutes}` ? <Spinner /> : <Plus aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />}
        Add
      </Button>
      {allowRemove && (
        <Button variant="outline" size="sm" disabled={disabled || !valid} onClick={() => void apply(-1)}>
          {busyKey === `extend:${-minutes}` ? <Spinner /> : <Minus aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />}
          Remove
        </Button>
      )}
      {text && !valid && (
        <span id="hk-custom-minutes-error" className="text-xs text-danger">
          Enter 1 to 1,440 minutes.
        </span>
      )}
    </form>
  );
}
