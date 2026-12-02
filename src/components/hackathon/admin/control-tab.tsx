'use client';

/**
 * Mission control: the clock and its buttons, the join code, the numbers that
 * matter while the event runs, spend over time, announcements, the activity
 * feed and the model lineup at a glance.
 */
import { AlertTriangle } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { buttonClass } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { StatTile } from '@/components/panel/ui';
import { cn } from '@/lib/utils';
import type { AdminModel } from '@/lib/hackathon/admin-types';
import { SOURCE_LABEL, hackathonClock } from '@/lib/hackathon/shared';
import { HackathonGlyph } from '@/components/hackathon/glyph';
import type { AdminTabProps } from './dashboard';
import { fmtMicros, fmtTokens } from './data';
import { BudgetBar, Panel, StatRow, budgetState, freshest, useServerClock } from './parts';
import { ControlClock } from './control-clock';
import { JoinCard } from './control-join';
import { BurnChart } from './control-burn';
import { ActivityFeed, AnnounceCard } from './control-feed';

const count = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');

export function ControlTab({ hackathonId, detail, live, refresh }: AdminTabProps) {
  const source = freshest(detail, live);
  const hackathon = source.hackathon;
  const now = useServerClock(source.serverNow);
  const status = hackathonClock(hackathon, now).status;

  const totals = live?.totals ?? null;
  const contestants = totals ? (totals.participants ?? 0) : null;
  const budgetUsd = hackathon.settings?.totalBudgetUsd ?? null;
  const budget = budgetUsd != null && totals ? budgetState(totals.billedMicros ?? 0, budgetUsd) : null;
  // Until the board answers, a tile shows a dash, not a zero that looks like a fact.
  const figure = (value: string) => (totals ? value : '—');

  return (
    <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <ControlClock hackathonId={hackathonId} hackathon={hackathon} now={now} contestants={contestants} refresh={refresh} />
        </div>
        <JoinCard hackathonId={hackathonId} hackathon={hackathon} status={status} contestants={contestants} refresh={refresh} />
      </div>

      <section aria-label="Key numbers" className="space-y-3">
        <StatRow>
          <StatTile
            label="Contestants"
            value={figure(count(totals?.participants))}
            sub={totals ? `${count(totals.online)} online now` : undefined}
          />
          <StatTile label="Projects" value={figure(count(totals?.projects))} />
          <StatTile label="Agents working now" value={figure(count(totals?.agentsRunning))} />
          <StatTile label="Dev servers up" value={figure(count(totals?.devServers))} />
          <StatTile
            label="Submissions"
            value={figure(count(totals?.submissions))}
            sub={totals && totals.participants > 0 ? `of ${count(totals.participants)} contestants` : undefined}
          />
          <StatTile
            label="Tokens"
            value={figure(fmtTokens((totals?.tokensIn ?? 0) + (totals?.tokensOut ?? 0)))}
            sub={totals ? `${fmtTokens(totals.tokensIn ?? 0)} in · ${fmtTokens(totals.tokensOut ?? 0)} out` : undefined}
          />
          <StatTile
            label="Billed"
            value={figure(fmtMicros(totals?.billedMicros ?? 0))}
            sub={budget ? (budget.tone === 'ok' ? 'Real money' : `${budget.word} · real money`) : 'Real money'}
            tone={budget && budget.tone !== 'ok' ? budget.tone : undefined}
          />
          <StatTile label="Covered by plan" value={figure(fmtMicros(totals?.planMicros ?? 0))} sub="At list price" />
        </StatRow>

        {budgetUsd != null && totals && (
          <Card className="px-4 py-3.5">
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted">
              <span className="font-medium text-fg">Budget for the whole hackathon</span>
              <span>Real money only. Usage covered by a plan doesn&apos;t count.</span>
            </div>
            <BudgetBar usedMicros={totals.billedMicros ?? 0} budgetUsd={budgetUsd} label="Budget for the whole hackathon" />
            {budget?.tone === 'danger' && (
              <p className="mt-2 text-xs leading-relaxed text-danger">
                Models that cost real money now refuse new requests. Raise the budget on the Usage tab to turn them back on.
              </p>
            )}
          </Card>
        )}
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Panel title="Spend over time" description="What the models cost as the event goes on.">
            {live ? (
              <BurnChart buckets={live.buckets} />
            ) : (
              <div className="flex h-44 items-center justify-center text-[13px] text-muted" role="status">
                Loading spend…
              </div>
            )}
          </Panel>
          <ActivityFeed events={live?.events} now={now} loading={!live} />
        </div>
        <div className="min-w-0 space-y-4">
          <AnnounceCard hackathonId={hackathonId} hackathon={hackathon} now={now} refresh={refresh} />
          <LineupGlance models={detail.models ?? []} />
        </div>
      </div>
    </div>
  );
}

function LineupGlance({ models }: { models: AdminModel[] }) {
  const sorted = [...models].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  const on = sorted.filter((m) => m.enabled).length;
  return (
    <Panel
      title="Model lineup"
      description={sorted.length ? `${on} of ${sorted.length} switched on.` : undefined}
      action={
        <a href="?tab=models" className={buttonClass({ variant: 'outline', size: 'sm' })}>
          Manage models
        </a>
      }
    >
      {sorted.length === 0 ? (
        <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-[13px] leading-relaxed text-muted">
          No models yet. Contestants need at least one switched on before the clock starts.
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {sorted.map((model) => (
            <li key={model.id} className="py-2.5 first:pt-0 last:pb-0">
              <div className="flex items-center gap-2.5">
                <span className={cn('flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-border bg-bg', !model.enabled && 'opacity-50')}>
                  <HackathonGlyph glyph={model.glyph} size={16} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className={cn('truncate text-sm font-medium', model.enabled ? 'text-fg' : 'text-muted')}>{model.label}</div>
                  <div className="truncate text-xs text-muted">{SOURCE_LABEL[model.source] ?? 'Unknown source'}</div>
                </div>
                <Badge tone={model.enabled ? 'success' : 'neutral'}>{model.enabled ? 'On' : 'Off'}</Badge>
              </div>
              {model.problem && (
                <p className="mt-1.5 flex items-start gap-1.5 text-xs leading-relaxed text-warning">
                  <AlertTriangle aria-hidden className="mt-0.5 h-3.5 w-3.5 shrink-0" strokeWidth={1.75} />
                  <span>{model.problem}</span>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
