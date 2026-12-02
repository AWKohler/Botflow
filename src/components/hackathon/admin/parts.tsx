'use client';
/* eslint-disable @next/next/no-img-element */

/**
 * Small pieces shared by the list, Control, Board and Usage tabs: the
 * skew-corrected clock, the mutation runner, and a few display parts.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Notice } from '@/components/ui/badge';
import { Button, type ButtonSize, type ButtonVariant } from '@/components/ui/button';
import { Card, SectionHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import type { AdminDetailResponse, AdminLiveResponse, AdminUsage } from '@/lib/hackathon/admin-types';
import { useNow } from '@/components/hackathon/use-hackathon';
import { fmtMicros } from './data';

/* ---------------------------------- time ----------------------------------- */

/** The server's clock, ticking: this browser's time plus how far off it is. */
export function useServerClock(serverNow: number, intervalMs = 1_000): number {
  const [offset, setOffset] = useState(0);
  useEffect(() => {
    if (serverNow) setOffset(serverNow - Date.now());
  }, [serverNow]);
  return useNow(intervalMs) + offset;
}

/** Whichever of the two polls answered last: its hackathon is the one to draw. */
export function freshest(detail: AdminDetailResponse, live: AdminLiveResponse | null) {
  return live && live.serverNow >= detail.serverNow ? live : detail;
}

/** 180 → "3h", 90 → "1h 30m", 2880 → "2d". */
export function fmtLength(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const d = Math.floor(total / 1440);
  const h = Math.floor((total % 1440) / 60);
  const m = total % 60;
  // Up to two days reads better in hours ("24h", "36h").
  if (d >= 2) return [`${d}d`, h ? `${h}h` : '', m ? `${m}m` : ''].filter(Boolean).join(' ');
  const hours = d * 24 + h;
  if (hours === 0) return `${m}m`;
  return m ? `${hours}h ${m}m` : `${hours}h`;
}

/** "4:32 PM" in the admin's own time zone. */
export function fmtTime(at: number | null | undefined): string {
  if (!at) return '';
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** "Nov 30, 2026". */
export function fmtDate(at: number | null | undefined): string {
  if (!at) return '';
  return new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

/** "4m", "2h", "3d": how long since `at`, without "ago". */
export function fmtSince(at: number | null | undefined, now: number): string {
  if (!at) return '';
  const s = Math.max(0, Math.floor((now - at) / 1000));
  if (s < 60) return 'under a minute';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/* ---------------------------------- text ----------------------------------- */

/** One line, at most `max` characters, cut on a word where it can be. */
export function excerpt(text: string | null | undefined, max = 120): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function errorMessage(err: unknown): string {
  // fetch() rejects with a TypeError when the request never reached the server.
  if (err instanceof TypeError) return "Couldn't reach Botflow. Check the connection and try again.";
  return err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.';
}

/* ---------------------------------- money ---------------------------------- */

export const ZERO_USAGE: AdminUsage = {
  requests: 0,
  tokensIn: 0,
  tokensOut: 0,
  cachedTokensRead: 0,
  cachedTokensWrite: 0,
  costMicros: 0,
  planMicros: 0,
  billedMicros: 0,
};

export function usageOf(usage: AdminUsage | null | undefined): AdminUsage {
  return usage ?? ZERO_USAGE;
}

/** A dollar field's text → the amount, null when empty, NaN when it isn't an amount. */
export function parseDollars(text: string): number | null {
  const clean = text.replace(/[$,\s]/g, '');
  if (!clean) return null;
  if (!/^\d*\.?\d*$/.test(clean) || clean === '.') return Number.NaN;
  const value = Number(clean);
  return Number.isFinite(value) && value >= 0 && value <= 1_000_000 ? value : Number.NaN;
}

export function dollarsText(usd: number | null | undefined): string {
  return usd == null ? '' : String(usd);
}

export type BudgetTone = 'ok' | 'warning' | 'danger';

/** How far through a budget: warn from 80%, used up at 100%. */
export function budgetState(usedMicros: number, budgetUsd: number): { pct: number; tone: BudgetTone; word: string } {
  const capMicros = Math.max(0, budgetUsd) * 1_000_000;
  const pct = capMicros > 0 ? (usedMicros / capMicros) * 100 : 100;
  if (pct >= 100) return { pct, tone: 'danger', word: 'Used up' };
  if (pct >= 80) return { pct, tone: 'warning', word: 'Nearly used up' };
  return { pct, tone: 'ok', word: 'Within budget' };
}

const BAR_TONE: Record<BudgetTone, string> = {
  ok: 'bg-accent/70',
  warning: 'bg-warning-solid',
  danger: 'bg-danger-solid',
};
const WORD_TONE: Record<BudgetTone, string> = {
  ok: 'text-muted',
  warning: 'text-warning',
  danger: 'text-danger',
};

/**
 * A budget as a bar with the amounts in words. `compact` is the table-cell
 * form: bar, percentage, and the state only once it needs attention.
 */
export function BudgetBar({
  usedMicros,
  budgetUsd,
  compact,
  label,
  className,
}: {
  usedMicros: number;
  budgetUsd: number;
  compact?: boolean;
  /** What the budget is for, read out with the bar. */
  label: string;
  className?: string;
}) {
  const state = budgetState(usedMicros, budgetUsd);
  const amounts = `${fmtMicros(usedMicros)} of ${fmtMicros(budgetUsd * 1_000_000)}`;
  const bar = (
    <div
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(Math.min(100, state.pct))}
      aria-valuetext={`${amounts}, ${state.word.toLowerCase()}`}
      className={cn('overflow-hidden rounded-full bg-soft', compact ? 'h-1.5' : 'h-2')}
    >
      <div className={cn('h-full rounded-full', BAR_TONE[state.tone])} style={{ width: `${Math.min(100, Math.max(0, state.pct))}%` }} />
    </div>
  );
  if (compact) {
    return (
      <div className={cn('min-w-[120px]', className)}>
        {bar}
        <div className="mt-1 flex items-baseline justify-between gap-2 text-xs tabular-nums text-muted">
          <span>{amounts}</span>
          {state.tone !== 'ok' && <span className={cn('font-medium', WORD_TONE[state.tone])}>{state.word}</span>}
        </div>
      </div>
    );
  }
  return (
    <div className={className}>
      <div className="mb-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 text-[13px]">
        <span className="tabular-nums text-fg">{amounts}</span>
        <span className={cn('tabular-nums', WORD_TONE[state.tone], state.tone !== 'ok' && 'font-medium')}>
          {state.word} · {Math.round(state.pct)}%
        </span>
      </div>
      {bar}
    </div>
  );
}

/* -------------------------------- mutations -------------------------------- */

/**
 * Runs one change at a time: `busy` names the control that is working (disable
 * on it), `error` holds the API's own sentence when it refuses, and the board
 * is fetched again before the control is released, so it never shows the
 * actions of a state that has just changed.
 */
export function useRun(refresh: () => Promise<void>) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const run = useCallback(
    async (key: string, change: () => Promise<unknown>): Promise<boolean> => {
      setBusy(key);
      setError(null);
      try {
        await change();
        await refresh();
        return true;
      } catch (err) {
        console.error(`[hackathon-admin] ${key} failed:`, errorMessage(err));
        if (alive.current) setError(errorMessage(err));
        return false;
      } finally {
        if (alive.current) setBusy(null);
      }
    },
    [refresh],
  );
  const clearError = useCallback(() => setError(null), []);
  return { busy, error, run, clearError };
}

/* --------------------------------- display --------------------------------- */

export function Spinner({ className }: { className?: string }) {
  return <Loader2 aria-hidden className={cn('h-3.5 w-3.5 animate-spin', className)} strokeWidth={2} />;
}

/** A titled card: the unit every tab is laid out in. */
export function Panel({
  title,
  description,
  action,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn('p-4 sm:p-5', className)}>
      <SectionHeader title={title} description={description} action={action} />
      <div className="mt-4">{children}</div>
    </Card>
  );
}

function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  const first = [...words[0]][0] ?? '';
  const last = words.length > 1 ? ([...words[words.length - 1]][0] ?? '') : '';
  return (first + last).toUpperCase();
}

/** A contestant's picture, or their initials when there is none (or it fails to load). */
export function Avatar({
  name,
  imageUrl,
  size = 32,
  className,
}: {
  name: string;
  imageUrl: string | null | undefined;
  size?: number;
  className?: string;
}) {
  const [failed, setFailed] = useState<string | null>(null);
  const box = { width: size, height: size };
  if (imageUrl && failed !== imageUrl) {
    return (
      <img
        src={imageUrl}
        alt=""
        aria-hidden
        referrerPolicy="no-referrer"
        onError={() => setFailed(imageUrl)}
        style={box}
        className={cn('shrink-0 rounded-full border border-border bg-elevated object-cover', className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ ...box, fontSize: Math.max(10, Math.round(size * 0.38)) }}
      className={cn(
        'inline-flex shrink-0 select-none items-center justify-center rounded-full border border-border bg-elevated font-medium text-muted',
        className,
      )}
    >
      {initials(name)}
    </span>
  );
}

/** Copies `value`; says so for a moment, or says why it couldn't. */
export function CopyButton({
  value,
  label,
  children,
  variant = 'outline',
  size = 'sm',
  className,
}: {
  value: string;
  /** What is copied, for screen readers ("Copy join code"). */
  label: string;
  children?: ReactNode;
  variant?: ButtonVariant;
  size?: ButtonSize;
  className?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  const copy = async () => {
    let next: 'copied' | 'failed' = 'copied';
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      next = 'failed';
    }
    setState(next);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState('idle'), 1_800);
  };
  const Icon = state === 'copied' ? Check : Copy;
  return (
    <Button variant={variant} size={size} onClick={copy} aria-label={children ? undefined : label} title={label} className={className}>
      <Icon aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />
      {children && <span>{state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy" : children}</span>}
      <span className="sr-only" role="status">
        {state === 'copied' ? 'Copied' : state === 'failed' ? "Couldn't copy. Select the text and copy it yourself." : ''}
      </span>
    </Button>
  );
}

/** "Are you sure" for an action that changes things for contestants. */
export function ConfirmDialog({
  open,
  onClose,
  title,
  children,
  confirmLabel,
  danger,
  busy,
  error,
  onConfirm,
  zIndex,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => void;
  zIndex?: number;
}) {
  return (
    <Dialog
      open={open}
      onClose={busy ? () => {} : onClose}
      title={title}
      size="sm"
      zIndex={zIndex}
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant={danger ? 'danger' : 'default'} onClick={onConfirm} disabled={busy}>
            {busy && <Spinner />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm leading-relaxed text-muted">
        {children}
        {error && <Notice tone="danger" role="alert">{error}</Notice>}
      </div>
    </Dialog>
  );
}

/** Eight stat tiles: two rows of four on a desktop (the panel's six-column grid would leave six and two). */
export function StatRow({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-2 gap-3 md:grid-cols-4">{children}</div>;
}

/** A tab that is waiting for the live board's first answer. */
export function BoardLoading({ what }: { what: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted" role="status">
      <Spinner className="h-4 w-4" />
      Loading {what}…
    </div>
  );
}
