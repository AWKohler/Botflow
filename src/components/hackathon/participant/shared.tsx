'use client';

/**
 * Pieces the Hackathon page and the editor's strip both use: how times are
 * worded, what this browser remembers, the live dot, a project's thumbnail,
 * and the rules for opening the submission dialog and reading out the clock.
 */
import { useEffect, useRef, useState } from 'react';
import { Laptop } from 'lucide-react';
import type { BadgeTone } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { HackathonClock, HackathonStateResponse, HackathonStatus } from '@/lib/hackathon/shared';

/* ---------------------------------- words --------------------------------- */

export const STATUS_TONE: Record<HackathonStatus, BadgeTone> = {
  draft: 'neutral',
  open: 'info',
  live: 'success',
  paused: 'warning',
  ended: 'danger',
  judging: 'accent',
  complete: 'neutral',
};

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** "45 minutes", "2 hours", "1 hour 30 minutes". */
export function formatWindow(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return plural(m, 'minute');
  return m === 0 ? plural(h, 'hour') : `${plural(h, 'hour')} ${plural(m, 'minute')}`;
}

/** "just now", "4 minutes ago", "2 hours ago", "3 days ago". Empty for a date that can't be read. */
export function timeAgo(at: string | number | null | undefined, now: number): string {
  if (at == null) return '';
  const ms = typeof at === 'number' ? at : Date.parse(at);
  if (!Number.isFinite(ms)) return '';
  const minutes = Math.floor(Math.max(0, now - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${plural(minutes, 'minute')} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${plural(hours, 'hour')} ago`;
  return `${plural(Math.floor(hours / 24), 'day')} ago`;
}

/** "3:42 PM" in the reader's own time zone. */
export function timeOfDay(at: string | number | null | undefined): string {
  if (at == null) return '';
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** "3:42 PM · 4 minutes ago" for an announcement; `now` is the server's clock when known. */
export function announcementTime(at: string, now: number): string {
  return [timeOfDay(at), timeAgo(at, now || Date.now())].filter(Boolean).join(' · ');
}

/* ------------------------- what this browser remembers ------------------------- */

// Private windows and blocked storage throw; the worst case is a dialog or a
// toast shown a second time.
function remembered(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string | null) {
  try {
    if (value === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // Nothing to do.
  }
}

const TAB_KEY = 'botflow:hackathon:tab';
const promptedKey = (hackathonId: string) => `botflow:hackathon:${hackathonId}:submit-prompted`;
const announcementKey = (hackathonId: string) => `botflow:hackathon:${hackathonId}:announcement`;

/** The announcement has been put in front of the contestant in this browser. */
export function announcementSeen(hackathonId: string, announcementId: string): boolean {
  return remembered(announcementKey(hackathonId)) === announcementId;
}

export function markAnnouncementSeen(hackathonId: string, announcementId: string) {
  remember(announcementKey(hackathonId), announcementId);
}

/* --------------------------------- nav tab -------------------------------- */

/**
 * Whether the site header shows the Hackathon tab, and whether the user's
 * hackathon is live. Until the first answer arrives the tab follows what this
 * browser saw last, so the nav does not re-center on every page load during
 * an event.
 */
export function useHackathonTab(hackathon: { state: HackathonStateResponse; loaded: boolean; clockOffset: number }): {
  show: boolean;
  live: boolean;
} {
  const { state, loaded, clockOffset } = hackathon;
  const [hint, setHint] = useState(false);
  useEffect(() => setHint(remembered(TAB_KEY) === '1'), []);
  const show = state.active || Boolean(state.hackathon);
  useEffect(() => {
    if (loaded) remember(TAB_KEY, show ? '1' : null);
  }, [loaded, show]);

  const h = state.hackathon;
  // The header does not tick: a poll every few seconds is close enough for a dot.
  const stillRunning = h?.endsAt == null || h.endsAt > Date.now() + clockOffset;
  return { show: loaded ? show : hint, live: h?.status === 'live' && stillRunning };
}

/** A small pulsing dot with its meaning in words for screen readers. */
export function LiveDot({ className, label = 'live now' }: { className?: string; label?: string }) {
  return (
    <span className={cn('relative ml-1.5 inline-flex size-1.5 shrink-0 align-middle', className)}>
      <span aria-hidden="true" className="absolute inline-flex size-full rounded-full bg-success-solid opacity-70 motion-safe:animate-ping" />
      <span aria-hidden="true" className="relative inline-flex size-1.5 rounded-full bg-success-solid" />
      <span className="sr-only">({label})</span>
    </span>
  );
}

/* -------------------------------- thumbnail ------------------------------- */

/** A project's preview image, or a quiet placeholder when there is none (yet, or it failed to load). */
export function ProjectThumb({ url, className }: { url: string | null | undefined; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const usable = url && failedUrl !== url ? url : null;
  return (
    <div className={cn('relative overflow-hidden bg-elevated', className)}>
      {usable ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={usable} alt="" className="h-full w-full object-cover object-top" onError={() => setFailedUrl(usable)} />
      ) : (
        <div className="absolute inset-0 flex items-center justify-center text-subtle">
          <Laptop aria-hidden="true" className="size-[38%] max-h-7 max-w-7" strokeWidth={1.5} />
        </div>
      )}
    </div>
  );
}

/* --------------------------- the submission prompt -------------------------- */

/**
 * Opens the submission dialog by itself once per hackathon per browser: the
 * moment the clock runs out while this page is open, or on arriving after
 * time is up with nothing submitted. Closing it sticks; `setOpen(true)` is
 * the Submit button.
 */
export function useSubmitPrompt(state: HackathonStateResponse, clock: HackathonClock | null) {
  const [open, setOpen] = useState(false);
  const hackathonId = state.hackathon?.id ?? null;
  const status = clock?.status ?? null;
  const canSubmit = state.me?.status === 'active' && !state.hackathon?.submissionsLocked;
  const submitted = Boolean(state.me?.submittedProjectId);
  const seen = useRef<{ id: string; status: HackathonStatus } | null>(null);

  useEffect(() => {
    if (!hackathonId || !status) return;
    const before = seen.current?.id === hackathonId ? seen.current.status : null;
    seen.current = { id: hackathonId, status };
    if (status !== 'ended' || !canSubmit) return;
    const ranOutHere = before === 'live' || before === 'paused';
    // Arriving later with a submission already in: nothing to ask.
    if (!ranOutHere && submitted) return;
    if (remembered(promptedKey(hackathonId))) return;
    remember(promptedKey(hackathonId), '1');
    setOpen(true);
  }, [hackathonId, status, canSubmit, submitted]);

  return [open, setOpen] as const;
}

/* ------------------------- the clock, for screen readers ------------------------ */

const STATUS_SENTENCE: Partial<Record<HackathonStatus, string>> = {
  live: 'The clock is running.',
  paused: 'The organizer paused the clock.',
  ended: 'Time is up.',
  judging: 'Judging has started. Submissions are closed.',
  complete: 'The results are in.',
};

/**
 * A sentence for a polite live region when the clock changes state or passes
 * ten minutes and one minute left. The ticking seconds are never read out.
 */
export function useClockAnnouncement(clock: HackathonClock | null): string {
  const [message, setMessage] = useState('');
  const status = clock?.status ?? null;
  const mark = clock?.status !== 'live' ? 0 : clock.remainingMs <= 60_000 ? 1 : clock.remainingMs <= 600_000 ? 10 : 0;
  const before = useRef<{ status: HackathonStatus; mark: number } | null>(null);

  useEffect(() => {
    if (!status) return;
    const prev = before.current;
    before.current = { status, mark };
    // Nothing is said on arrival: the page already states where things stand.
    if (!prev) return;
    if (prev.status !== status) setMessage(STATUS_SENTENCE[status] ?? '');
    else if (mark && mark !== prev.mark && (prev.mark === 0 || mark < prev.mark)) {
      setMessage(mark === 1 ? 'One minute left.' : 'Ten minutes left.');
    }
  }, [status, mark]);

  return message;
}

/** Which color and motion the countdown's bar takes. */
export function clockUrgency(clock: HackathonClock): 'normal' | 'warning' | 'danger' | 'paused' | 'over' {
  if (clock.status === 'paused') return 'paused';
  if (clock.status !== 'live') return 'over';
  if (clock.remainingMs <= 60_000) return 'danger';
  // The last tenth of the build window.
  return clock.progress >= 0.9 ? 'warning' : 'normal';
}

export const URGENCY_BAR: Record<ReturnType<typeof clockUrgency>, string> = {
  normal: 'bg-accent',
  warning: 'bg-warning-solid',
  danger: 'bg-danger-solid motion-safe:animate-pulse',
  paused: 'bg-subtle',
  over: 'bg-danger-solid',
};
