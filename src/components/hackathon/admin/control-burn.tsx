'use client';

/**
 * Spend over time: stacked bars, one per five minutes (wider steps for a long
 * hackathon), real money at the bottom and plan-covered usage above it. The
 * two series differ in more than colour: the plan series is hatched, and the
 * legend carries each total as a number.
 */
import { useMemo, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from '@/lib/utils';
import type { AdminBucket } from '@/lib/hackathon/admin-types';
import { fmtMicros, fmtTokens } from './data';
import { fmtLength, fmtTime } from './parts';

const BUCKET_MS = 5 * 60_000;
/** A lone bucket is drawn in an hour of empty time, not as one bar the width of the card. */
const MIN_SLOTS = 12;
const MAX_BARS = 48;

interface Bar {
  at: number;
  spanMs: number;
  billedMicros: number;
  planMicros: number;
  tokens: number;
  requests: number;
}

/** Every five minutes from the first bucket to the last (quiet stretches included), merged down to at most MAX_BARS. */
function toBars(buckets: AdminBucket[]): Bar[] {
  const clean = buckets
    .filter((b) => b && Number.isFinite(b.at))
    .map((b) => ({
      at: b.at,
      billedMicros: Math.max(0, b.billedMicros || 0),
      planMicros: Math.max(0, b.planMicros || 0),
      tokens: Math.max(0, b.tokens || 0),
      requests: Math.max(0, b.requests || 0),
    }))
    .sort((a, b) => a.at - b.at);
  if (clean.length === 0) return [];

  const first = clean[0].at;
  const slots = Math.max(MIN_SLOTS, Math.round((clean[clean.length - 1].at - first) / BUCKET_MS) + 1);
  const group = Math.max(1, Math.ceil(slots / MAX_BARS));
  const count = Math.ceil(slots / group);
  const bars: Bar[] = Array.from({ length: count }, (_, i) => ({
    at: first + i * group * BUCKET_MS,
    spanMs: group * BUCKET_MS,
    billedMicros: 0,
    planMicros: 0,
    tokens: 0,
    requests: 0,
  }));
  for (const b of clean) {
    const bar = bars[Math.min(count - 1, Math.floor(Math.round((b.at - first) / BUCKET_MS) / group))];
    bar.billedMicros += b.billedMicros;
    bar.planMicros += b.planMicros;
    bar.tokens += b.tokens;
    bar.requests += b.requests;
  }
  return bars;
}

/**
 * Plan-covered usage: a neutral, hatched fill, so it never rides on colour
 * alone. Drawn in the element's own text colour (set with `text-subtle`).
 */
const HATCH = {
  backgroundImage:
    'repeating-linear-gradient(135deg, currentColor 0 2px, color-mix(in oklab, currentColor 28%, transparent) 2px 5px)',
};

export function BurnChart({ buckets }: { buckets: AdminBucket[] | null | undefined }) {
  const bars = useMemo(() => toBars(buckets ?? []), [buckets]);
  const [active, setActive] = useState<number | null>(null);

  const billed = bars.reduce((sum, b) => sum + b.billedMicros, 0);
  const plan = bars.reduce((sum, b) => sum + b.planMicros, 0);
  const peak = Math.max(0, ...bars.map((b) => b.billedMicros + b.planMicros));

  if (bars.length === 0 || peak === 0) {
    return (
      <div className="flex h-44 flex-col items-center justify-center rounded-lg border border-dashed border-border px-6 text-center">
        <p className="text-sm font-medium text-fg">No spend yet</p>
        <p className="mt-1 max-w-xs text-[13px] leading-relaxed text-muted">
          Once agents start working, what they cost shows here in five-minute steps.
        </p>
      </div>
    );
  }

  const step = fmtLength(bars[0].spanMs / 60_000);
  const last = bars[bars.length - 1];
  const middle = bars[Math.floor((bars.length - 1) / 2)];
  const shown = active != null ? bars[active] : null;

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    const index = Math.floor(((e.clientX - box.left) / box.width) * bars.length);
    setActive(Math.min(bars.length - 1, Math.max(0, index)));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') return setActive(null);
    const move = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!move) return;
    e.preventDefault();
    setActive((cur) => Math.min(bars.length - 1, Math.max(0, (cur ?? (move > 0 ? -1 : bars.length)) + move)));
  };

  return (
    <figure className="m-0">
      <figcaption className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-1.5 text-[13px]">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-2.5 w-2.5 rounded-[3px] bg-accent" />
          <span className="text-muted">Billed</span>
          <span className="font-medium tabular-nums text-fg">{fmtMicros(billed)}</span>
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="h-2.5 w-2.5 rounded-[3px] text-subtle" style={HATCH} />
          <span className="text-muted">Covered by plan</span>
          <span className="font-medium tabular-nums text-fg">{fmtMicros(plan)}</span>
        </span>
        <span className="text-xs text-muted sm:ml-auto">per {step}</span>
      </figcaption>

      <div
        role="group"
        tabIndex={0}
        aria-label={`Spend per ${step}. Use the left and right arrow keys to read each step.`}
        onPointerMove={onMove}
        onPointerLeave={() => setActive(null)}
        onKeyDown={onKey}
        onBlur={() => setActive(null)}
        className="relative rounded-md outline-none focus-visible:ring-3 focus-visible:ring-accent/25"
      >
        {/* The scale: the top hairline is the busiest step, labelled with its amount. */}
        <div aria-hidden className="mb-1 text-[11px] tabular-nums text-muted">
          {fmtMicros(peak)} <span className="text-subtle">busiest {step}</span>
        </div>

        <div className="flex h-40 items-end gap-[2px] border-b border-t border-b-border-strong border-t-border">
          {bars.map((bar, i) => {
            const total = bar.billedMicros + bar.planMicros;
            const height = total > 0 ? Math.max(2, (total / peak) * 100) : 0;
            const billedShare = total > 0 ? (bar.billedMicros / total) * 100 : 0;
            return (
              <div
                key={bar.at}
                className={cn('flex h-full min-w-0 flex-1 flex-col justify-end rounded-t-[4px]', active === i && 'bg-elevated')}
              >
                {total > 0 && (
                  <div
                    className={cn('flex w-full flex-col gap-[2px] overflow-hidden rounded-t-[4px]', active != null && active !== i && 'opacity-55')}
                    style={{ height: `${height}%` }}
                  >
                    {bar.planMicros > 0 && <div className="min-h-[2px] flex-1 text-subtle" style={HATCH} />}
                    {bar.billedMicros > 0 && (
                      <div className="min-h-[2px] shrink-0 bg-accent" style={{ height: bar.planMicros > 0 ? `${billedShare}%` : '100%' }} />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        {shown && active != null && (
          <div
            role="status"
            className="pointer-events-none absolute bottom-full z-10 mb-1 w-max max-w-[16rem] rounded-lg border border-border bg-bg px-3 py-2 text-xs shadow-lg"
            // Anchored over its bar, sliding from left-aligned to right-aligned across the chart so it never leaves the card.
            style={{
              left: `${((active + 0.5) / bars.length) * 100}%`,
              transform: `translateX(-${((active + 0.5) / bars.length) * 100}%)`,
            }}
          >
            <div className="font-medium text-fg">
              {fmtTime(shown.at)} – {fmtTime(shown.at + shown.spanMs)}
            </div>
            <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-4 gap-y-0.5 tabular-nums">
              <dt className="text-muted">Billed</dt>
              <dd className="text-right text-fg">{fmtMicros(shown.billedMicros)}</dd>
              <dt className="text-muted">Covered by plan</dt>
              <dd className="text-right text-fg">{fmtMicros(shown.planMicros)}</dd>
              <dt className="text-muted">Requests</dt>
              <dd className="text-right text-fg">{shown.requests.toLocaleString('en-US')}</dd>
              <dt className="text-muted">Tokens</dt>
              <dd className="text-right text-fg">{fmtTokens(shown.tokens)}</dd>
            </dl>
          </div>
        )}
      </div>

      <div aria-hidden className="mt-1.5 flex justify-between text-[11px] tabular-nums text-muted">
        <span>{fmtTime(bars[0].at)}</span>
        {bars.length > 2 && <span>{fmtTime(middle.at + middle.spanMs / 2)}</span>}
        <span>{fmtTime(last.at + last.spanMs)}</span>
      </div>

      {/* The same numbers as a table, for screen readers. */}
      <table className="sr-only">
        <caption>Spend per {step}</caption>
        <thead>
          <tr>
            <th scope="col">From</th>
            <th scope="col">Billed</th>
            <th scope="col">Covered by plan</th>
            <th scope="col">Requests</th>
          </tr>
        </thead>
        <tbody>
          {bars
            .filter((b) => b.requests > 0 || b.billedMicros + b.planMicros > 0)
            .map((b) => (
              <tr key={b.at}>
                <th scope="row">{fmtTime(b.at)}</th>
                <td>{fmtMicros(b.billedMicros)}</td>
                <td>{fmtMicros(b.planMicros)}</td>
                <td>{b.requests}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </figure>
  );
}
