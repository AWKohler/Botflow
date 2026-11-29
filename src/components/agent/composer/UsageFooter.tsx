'use client';

/**
 * The composer's footer: the two things that run out, each with its name.
 * On the left, this conversation's context window; on the right, the
 * allowance the turn draws on (the Claude plan, or Botflow credits).
 */
import { useState } from 'react';
import { cn } from '@/lib/utils';
import { useClampToViewport } from '@/components/ui/use-clamp-to-viewport';

export function formatTokenCount(tokens: number): string {
  const trim = (n: number) => n.toFixed(1).replace(/\.0$/, '');
  if (tokens >= 1_000_000) return `${trim(tokens / 1_000_000)}M`;
  if (tokens >= 1000) return `${trim(tokens / 1000)}K`;
  return String(tokens);
}

/** Hover wrapper for the usage label — the tooltip spells out every allowance. */
function GaugeWithTooltip({ label, lines, children }: { label: string; lines: string[]; children: React.ReactNode }) {
  const [hovered, setHovered] = useState(false);
  const tooltipRef = useClampToViewport<HTMLDivElement>(hovered);
  return (
    <div className="relative inline-flex" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
      {children}
      {hovered && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute bottom-full right-0 z-50 mb-1.5 w-max max-w-[min(280px,calc(100vw-16px))] rounded-lg border border-border bg-bg px-3 py-2 shadow-lg inset-shadow-bevel-top dark:border-border-strong dark:bg-elevated"
        >
          <div className="text-xs font-medium text-fg">{label}</div>
          {lines.map((line, i) => (
            <div key={i} className="text-xs leading-relaxed text-muted tabular-nums">{line}</div>
          ))}
        </div>
      )}
    </div>
  );
}

export function UsageFooter({
  contextTokens,
  maxTokens,
  compacting,
  claudePlan,
  creditPct,
}: {
  /** Tokens in the conversation's context; 0 hides the meter. */
  contextTokens: number;
  maxTokens: number;
  compacting: boolean;
  /** The Claude plan's utilisation, when the turn runs on it. */
  claudePlan: { fiveHour: number | null; sevenDay: number | null } | null;
  /** Botflow weekly credits used, 0–100. Null until loaded. */
  creditPct: number | null;
}) {
  const showContext = contextTokens > 0 || compacting;
  const session = claudePlan?.fiveHour ?? null;
  const week = claudePlan?.sevenDay ?? null;
  // The label names whichever limit is closest to running out.
  const usage: { label: string; pct: number } | null = claudePlan
    ? (session ?? 0) >= (week ?? 0)
      ? { label: 'Claude session', pct: session ?? 0 }
      : { label: 'Claude week', pct: week ?? 0 }
    : creditPct !== null
      ? { label: 'Weekly credits', pct: creditPct }
      : null;
  if (!showContext && !usage) return null;

  const ratio = maxTokens > 0 ? contextTokens / maxTokens : 0;
  const barColor = ratio >= 0.9 ? 'bg-danger-solid' : ratio >= 0.7 ? 'bg-warning-solid' : 'bg-fg/40';

  return (
    // A container: in a narrow chat column the bar steps aside so the two
    // figures stay on one line (and they wrap, never overlap, if even that is too wide).
    <div className="@container flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border px-3.5 py-2 text-xs tabular-nums">
      {showContext ? (
        <div
          className="flex flex-1 cursor-help items-center gap-2.5"
          aria-label="Context window used"
          title="Context window used vs. total — how much of the model's memory this conversation is using. Older messages are auto-summarized as it fills up."
        >
          <div className="hidden h-1 min-w-6 flex-1 overflow-hidden rounded-full bg-soft @[20rem]:block">
            <div
              className={cn('h-full rounded-full transition-all duration-300', compacting ? 'animate-pulse bg-fg/40' : barColor)}
              style={{ width: `${Math.min(ratio * 100, 100)}%` }}
            />
          </div>
          <span
            className={cn(
              'whitespace-nowrap',
              compacting ? 'text-muted' : ratio >= 0.9 ? 'text-danger' : ratio >= 0.7 ? 'text-warning' : 'text-muted',
            )}
          >
            {compacting ? 'Compacting…' : `Context ${formatTokenCount(contextTokens)} / ${formatTokenCount(maxTokens)}`}
          </span>
        </div>
      ) : (
        <span className="flex-1" />
      )}
      {usage && (
        <GaugeWithTooltip
          label={claudePlan ? 'Running on your Claude subscription' : 'Usage — Botflow credits'}
          lines={[
            ...(claudePlan
              ? [
                  ...(session !== null ? [`Claude session (5h): ${session}% used`] : []),
                  ...(week !== null ? [`Claude week (7d): ${week}% used`] : []),
                ]
              : []),
            ...(creditPct !== null ? [`Botflow credits this week: ${Math.round(creditPct)}% used`] : []),
          ]}
        >
          <span
            className={cn(
              'cursor-help whitespace-nowrap',
              showContext && 'min-[380px]:border-l min-[380px]:border-border min-[380px]:pl-3',
              usage.pct >= 80 ? 'text-danger' : usage.pct >= 60 ? 'text-warning' : 'text-muted',
            )}
          >
            {usage.label} {Math.round(usage.pct)}% used
          </span>
        </GaugeWithTooltip>
      )}
    </div>
  );
}
