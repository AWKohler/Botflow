'use client';

/**
 * Shown above the landing page's prompt box to someone taking part in a
 * hackathon: projects started on the landing page are their own, so a
 * contestant who meant to build for the hackathon is sent to its page.
 * Renders nothing for everyone else (and until the hackathon state loads),
 * so the page doesn't move for people who aren't in one.
 */
import Link from 'next/link';
import { ArrowRight, Trophy } from 'lucide-react';
import { STATUS_LABEL, formatCountdown } from '@/lib/hackathon/shared';
import { cn } from '@/lib/utils';
import { useHackathon, useHackathonClock } from './use-hackathon';

export function LandingHackathonNotice({ className }: { className?: string }) {
  const hackathon = useHackathon();
  const clock = useHackathonClock(hackathon);
  const event = hackathon.state.hackathon;
  if (!event || !clock || hackathon.state.me?.status !== 'active') return null;
  const status = clock.status;
  if (status !== 'open' && status !== 'live' && status !== 'paused' && status !== 'ended') return null;

  const running = status === 'live' || status === 'paused';
  const detail =
    status === 'ended'
      ? 'Time’s up. Choose your submission on the hackathon page.'
      : 'Projects for the hackathon start on its page. One you start here is your own and can’t be submitted.';

  return (
    <div
      role="note"
      aria-label={`You're in ${event.name}`}
      className={cn(
        'mx-auto flex max-w-2xl flex-col items-stretch gap-3 rounded-2xl border border-[var(--sand-border)] bg-[var(--sand-surface)] p-3 text-left shadow-[0_2px_0_rgba(0,0,0,0.02),0_12px_32px_-18px_rgba(0,0,0,0.18)] sm:flex-row sm:items-center sm:gap-4 sm:p-3.5 sm:pl-4',
        'motion-safe:animate-[fadeIn_0.3s_ease-out]',
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <span
          aria-hidden
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[var(--sand-border)] bg-[var(--sand-elevated)] text-accent"
        >
          <Trophy className="h-4 w-4" strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <p className="text-sm text-[var(--sand-text)] [overflow-wrap:anywhere]">
            You’re in <span className="font-semibold">{event.name}</span>
            <span className="text-[var(--sand-text-muted)]">
              {' · '}
              {STATUS_LABEL[status]}
              {running && (
                <>
                  {' · '}
                  <span className="font-mono tabular-nums">{formatCountdown(clock.remainingMs)}</span> left
                </>
              )}
            </span>
          </p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-[var(--sand-text-muted)]">{detail}</p>
        </div>
      </div>
      <Link
        href="/hackathon"
        className="inline-flex h-9 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--sand-text)] bg-linear-to-b from-white/[0.09] to-white/0 px-4 text-sm font-medium text-[var(--sand-bg)] shadow-md inset-shadow-bevel-ink transition hover:opacity-85 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50 focus-visible:ring-offset-2 focus-visible:ring-offset-[var(--sand-surface)] pointer-coarse:h-11"
      >
        Go to the hackathon
        <ArrowRight aria-hidden className="h-4 w-4" />
      </Link>
    </div>
  );
}
