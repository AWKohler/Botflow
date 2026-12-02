'use client';

/**
 * Tokens and money: totals, who used what, what each model served and who
 * paid for it, and the budgets that cap real spending.
 */
import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown, Download } from 'lucide-react';
import { Badge, Notice } from '@/components/ui/badge';
import { Button, buttonClass } from '@/components/ui/button';
import { Field, TextInput } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { tableFrameClass, tableHeadCellClass, tableHeadRowClass } from '@/components/ui/table';
import { StatTile } from '@/components/panel/ui';
import { cn } from '@/lib/utils';
import type { AdminModel, AdminParticipant, AdminUsage } from '@/lib/hackathon/admin-types';
import { SOURCE_LABEL, type HackathonFunding } from '@/lib/hackathon/shared';
import { HackathonGlyph } from '@/components/hackathon/glyph';
import type { AdminTabProps } from './dashboard';
import { ADMIN_API, adminApi, fmtMicros, fmtTokens } from './data';
import { Avatar, BoardLoading, BudgetBar, Panel, Spinner, StatRow, dollarsText, freshest, parseDollars, usageOf, useRun } from './parts';

const num = (n: number | null | undefined) => (n ?? 0).toLocaleString('en-US');

export function UsageTab({ hackathonId, detail, live, refresh }: AdminTabProps) {
  // On: money columns count real money only. Off: everything at list price.
  const [leaveOutPlan, setLeaveOutPlan] = useState(true);
  const hackathon = freshest(detail, live).hackathon;

  if (!live) return <BoardLoading what="usage" />;

  const totals = usageOf(live.totals);
  const cost = (u: AdminUsage) => (leaveOutPlan ? u.billedMicros : u.costMicros) ?? 0;
  const costLabel = leaveOutPlan ? 'Billed' : 'List price';

  return (
    <div className="space-y-8">
      <section aria-label="Totals">
        <StatRow>
          <StatTile label="List price of everything" value={fmtMicros(totals.costMicros)} sub="Billed plus covered by plan" />
          <StatTile label="Billed" value={fmtMicros(totals.billedMicros)} sub="Real money" />
          <StatTile label="Covered by plan" value={fmtMicros(totals.planMicros)} sub="At list price" />
          <StatTile label="Requests" value={num(totals.requests)} />
          <StatTile label="Tokens in" value={fmtTokens(totals.tokensIn)} />
          <StatTile label="Tokens out" value={fmtTokens(totals.tokensOut)} />
          <StatTile label="Cached read" value={fmtTokens(totals.cachedTokensRead)} />
          <StatTile label="Cached write" value={fmtTokens(totals.cachedTokensWrite)} />
        </StatRow>
      </section>

      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 rounded-xl border border-border bg-surface px-4 py-3">
        <label className="flex min-w-0 cursor-pointer items-start gap-3">
          <Switch
            checked={leaveOutPlan}
            onChange={setLeaveOutPlan}
            aria-label="Leave out usage covered by a Claude or ChatGPT plan"
            className="mt-0.5"
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium text-fg">Leave out usage covered by a Claude or ChatGPT plan</span>
            <span className="block text-xs leading-relaxed text-muted" aria-live="polite">
              {leaveOutPlan
                ? 'Cost columns show what was billed: real money only.'
                : 'Cost columns show the list price of everything, including what a plan covered.'}
            </span>
          </span>
        </label>
        <a href={`${ADMIN_API}/${hackathonId}/export`} download className={buttonClass({ variant: 'outline', size: 'sm' })}>
          <Download aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />
          Export CSV
        </a>
      </div>

      <ContestantTable
        participants={live.participants ?? []}
        defaultBudgetUsd={hackathon.settings?.perUserBudgetUsd ?? null}
        cost={cost}
        costLabel={costLabel}
      />

      <ModelTable lineup={detail.models ?? []} served={live.models ?? []} cost={cost} costLabel={costLabel} />

      <BudgetsEditor
        hackathonId={hackathonId}
        totalBudgetUsd={hackathon.settings?.totalBudgetUsd ?? null}
        perUserBudgetUsd={hackathon.settings?.perUserBudgetUsd ?? null}
        billedMicros={totals.billedMicros}
        refresh={refresh}
      />
    </div>
  );
}

/* ------------------------------- shared cells ------------------------------ */

const cell = 'px-3 py-2.5 align-middle';
const numCell = cn(cell, 'text-right tabular-nums');

function SectionTitle({ title, hint }: { title: string; hint?: ReactNode }) {
  return (
    <div className="mb-3 flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:gap-2">
      <h2 className="text-[15px] font-semibold text-fg">{title}</h2>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </div>
  );
}

/** A share of the whole as a bar with its percentage. */
function ShareBar({ value, total }: { value: number; total: number }) {
  const pct = total > 0 ? (value / total) * 100 : 0;
  return (
    <div className="flex min-w-[110px] items-center gap-2">
      <div aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-soft">
        <div className="h-full rounded-full bg-accent/70" style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      <span className="w-10 text-right text-xs tabular-nums text-muted">
        {pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`}
      </span>
    </div>
  );
}

/* ------------------------------- contestants ------------------------------- */

type SortKey = 'name' | 'requests' | 'tokensIn' | 'tokensOut' | 'cached' | 'cost' | 'budget';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

function ContestantTable({
  participants,
  defaultBudgetUsd,
  cost,
  costLabel,
}: {
  participants: AdminParticipant[];
  defaultBudgetUsd: number | null;
  cost: (u: AdminUsage) => number;
  costLabel: string;
}) {
  const [sort, setSort] = useState<Sort>({ key: 'cost', dir: 'desc' });

  const rows = useMemo(
    () =>
      participants.map((p) => {
        const usage = usageOf(p.usage);
        const budgetUsd = p.budgetUsd ?? defaultBudgetUsd;
        return {
          p,
          usage,
          budgetUsd,
          cached: usage.cachedTokensRead + usage.cachedTokensWrite,
          // Budgets cap real money, whichever way the cost columns are set.
          budgetPct: budgetUsd == null ? -1 : budgetUsd > 0 ? usage.billedMicros / (budgetUsd * 1_000_000) : 1,
        };
      }),
    [participants, defaultBudgetUsd],
  );
  const total = rows.reduce((sum, r) => sum + cost(r.usage), 0);
  const showBudget = rows.some((r) => r.budgetUsd != null);

  const sorted = [...rows].sort((a, b) => {
    const value = (r: (typeof rows)[number]): number | string => {
      switch (sort.key) {
        case 'name':
          return (r.p.name ?? '').toLowerCase();
        case 'requests':
          return r.usage.requests;
        case 'tokensIn':
          return r.usage.tokensIn;
        case 'tokensOut':
          return r.usage.tokensOut;
        case 'cached':
          return r.cached;
        case 'budget':
          return r.budgetPct;
        default:
          return cost(r.usage);
      }
    };
    const av = value(a);
    const bv = value(b);
    const order = typeof av === 'string' || typeof bv === 'string' ? String(av).localeCompare(String(bv)) : av - bv;
    return (sort.dir === 'asc' ? order : -order) || (a.p.name ?? '').localeCompare(b.p.name ?? '') || a.p.id.localeCompare(b.p.id);
  });

  const header = (key: SortKey, label: string, opts: { right?: boolean; className?: string } = {}) => {
    const active = sort.key === key;
    const Icon = !active ? ChevronsUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
    return (
      <th
        scope="col"
        aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
        className={cn(tableHeadCellClass, 'p-0', opts.className)}
      >
        <button
          type="button"
          onClick={() =>
            setSort((cur) =>
              cur.key === key ? { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: key === 'name' ? 'asc' : 'desc' },
            )
          }
          className={cn(
            'flex w-full items-center gap-1 whitespace-nowrap px-3 py-2 font-medium transition-colors hover:text-fg pointer-coarse:py-3',
            opts.right && 'justify-end',
            active ? 'text-fg' : 'text-muted',
          )}
        >
          {label}
          <Icon aria-hidden className={cn('h-3 w-3 shrink-0', !active && 'opacity-50')} strokeWidth={2} />
        </button>
      </th>
    );
  };

  return (
    <section>
      <SectionTitle title="By contestant" hint="Select a column heading to sort by it." />
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted">
          No contestants yet. Usage shows here per person once they join and start building.
        </p>
      ) : (
        <div className={cn(tableFrameClass, 'bg-surface')}>
          <table className="w-full min-w-[760px] text-[13px]">
            <thead>
              <tr className={tableHeadRowClass}>
                {header('name', 'Contestant')}
                {header('requests', 'Requests', { right: true })}
                {header('tokensIn', 'Tokens in', { right: true })}
                {header('tokensOut', 'Tokens out', { right: true })}
                {header('cached', 'Cached', { right: true })}
                {header('cost', costLabel, { right: true })}
                <th scope="col" className={tableHeadCellClass}>
                  Share of {costLabel.toLowerCase()}
                </th>
                {showBudget && header('budget', 'Budget used (billed)')}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {sorted.map(({ p, usage, budgetUsd, cached }) => (
                <tr key={p.id}>
                  <th scope="row" className={cn(cell, 'text-left font-normal')}>
                    <span className="flex items-center gap-2.5">
                      <Avatar name={p.name ?? ''} imageUrl={p.imageUrl} size={24} />
                      <span className="min-w-0">
                        <span className="flex items-center gap-1.5">
                          <span className="max-w-[14rem] truncate font-medium text-fg">{p.name || 'Contestant'}</span>
                          {p.status === 'removed' && <Badge tone="danger">Removed</Badge>}
                        </span>
                        {p.email && <span className="block max-w-[16rem] truncate text-xs text-muted">{p.email}</span>}
                      </span>
                    </span>
                  </th>
                  <td className={cn(numCell, 'text-muted')}>{num(usage.requests)}</td>
                  <td className={cn(numCell, 'text-muted')}>{fmtTokens(usage.tokensIn)}</td>
                  <td className={cn(numCell, 'text-muted')}>{fmtTokens(usage.tokensOut)}</td>
                  <td className={cn(numCell, 'text-muted')}>{fmtTokens(cached)}</td>
                  <td className={cn(numCell, 'font-medium text-fg')}>{fmtMicros(cost(usage))}</td>
                  <td className={cell}>
                    <ShareBar value={cost(usage)} total={total} />
                  </td>
                  {showBudget && (
                    <td className={cell}>
                      {budgetUsd != null ? (
                        <BudgetBar
                          compact
                          usedMicros={usage.billedMicros}
                          budgetUsd={budgetUsd}
                          label={`${p.name || 'Contestant'}: budget used${p.budgetUsd != null ? ' (their own budget)' : ''}`}
                        />
                      ) : (
                        <span className="text-xs text-muted">No cap</span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t border-border-strong bg-elevated/40 font-medium">
                <th scope="row" className={cn(cell, 'text-left text-fg')}>
                  Total
                </th>
                <td className={numCell}>{num(rows.reduce((s, r) => s + r.usage.requests, 0))}</td>
                <td className={numCell}>{fmtTokens(rows.reduce((s, r) => s + r.usage.tokensIn, 0))}</td>
                <td className={numCell}>{fmtTokens(rows.reduce((s, r) => s + r.usage.tokensOut, 0))}</td>
                <td className={numCell}>{fmtTokens(rows.reduce((s, r) => s + r.cached, 0))}</td>
                <td className={cn(numCell, 'text-fg')}>{fmtMicros(total)}</td>
                <td className={cell} />
                {showBudget && <td className={cell} />}
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

/* ---------------------------------- models --------------------------------- */

interface ModelRow {
  id: string;
  label: string;
  glyph: string | null;
  paidBy: string;
  usage: AdminUsage;
  budgetUsd: number | null;
  state: 'on' | 'off' | 'deleted';
  order: number;
}

/** The lineup joined with what was served. An entry deleted mid-event still has usage: it keeps a row. */
function modelRows(lineup: AdminModel[], served: { id: string; label: string; funding: HackathonFunding; usage: AdminUsage }[]): ModelRow[] {
  const usageById = new Map(served.map((s) => [s.id, s]));
  const rows: ModelRow[] = lineup.map((m, i) => ({
    id: m.id,
    label: m.label,
    glyph: m.glyph,
    paidBy: SOURCE_LABEL[m.source] ?? 'Unknown',
    usage: usageOf(usageById.get(m.id)?.usage),
    budgetUsd: m.budgetUsd ?? null,
    state: m.enabled ? 'on' : 'off',
    order: m.sortOrder ?? i,
  }));
  const known = new Set(lineup.map((m) => m.id));
  for (const s of served) {
    if (known.has(s.id)) continue;
    rows.push({
      id: s.id,
      label: s.label || 'Deleted model',
      glyph: null,
      // The entry is gone, and with it where it was served from; only who paid is kept.
      paidBy: s.funding === 'plan' ? 'Claude or ChatGPT plan' : 'Botflow API key or custom endpoint',
      usage: usageOf(s.usage),
      budgetUsd: null,
      state: 'deleted',
      order: Number.MAX_SAFE_INTEGER,
    });
  }
  return rows;
}

function ModelTable({
  lineup,
  served,
  cost,
  costLabel,
}: {
  lineup: AdminModel[];
  served: { id: string; label: string; funding: HackathonFunding; usage: AdminUsage }[];
  cost: (u: AdminUsage) => number;
  costLabel: string;
}) {
  const rows = modelRows(lineup, served).sort(
    (a, b) => cost(b.usage) - cost(a.usage) || b.usage.costMicros - a.usage.costMicros || a.order - b.order,
  );
  const showBudget = rows.some((r) => r.budgetUsd != null);
  return (
    <section>
      <SectionTitle title="By model" hint="Highest cost first." />
      {rows.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border px-6 py-10 text-center text-sm text-muted">
          No models in the lineup yet. Add them on the Models tab.
        </p>
      ) : (
        <div className={cn(tableFrameClass, 'bg-surface')}>
          <table className="w-full min-w-[640px] text-[13px]">
            <thead>
              <tr className={tableHeadRowClass}>
                <th scope="col" className={tableHeadCellClass}>Model</th>
                <th scope="col" className={tableHeadCellClass}>Paid by</th>
                <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>Requests</th>
                <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>Tokens</th>
                <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>{costLabel}</th>
                {showBudget && <th scope="col" className={tableHeadCellClass}>Model budget (list price)</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {rows.map((row) => (
                <tr key={row.id}>
                  <th scope="row" className={cn(cell, 'text-left font-normal')}>
                    <span className="flex items-center gap-2.5">
                      <span className={cn('flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-border bg-bg', row.state !== 'on' && 'opacity-60')}>
                        <HackathonGlyph glyph={row.glyph} size={14} />
                      </span>
                      <span className="max-w-[14rem] truncate font-medium text-fg">{row.label}</span>
                      {row.state === 'off' && <Badge>Off</Badge>}
                      {row.state === 'deleted' && <Badge tone="warning">Deleted</Badge>}
                    </span>
                  </th>
                  <td className={cn(cell, 'whitespace-nowrap text-muted')}>{row.paidBy}</td>
                  <td className={cn(numCell, 'text-muted')}>{num(row.usage.requests)}</td>
                  <td className={cn(numCell, 'text-muted')}>
                    <span title={`${fmtTokens(row.usage.tokensIn)} in · ${fmtTokens(row.usage.tokensOut)} out`}>
                      {fmtTokens(row.usage.tokensIn + row.usage.tokensOut)}
                    </span>
                  </td>
                  <td className={cn(numCell, 'font-medium text-fg')}>{fmtMicros(cost(row.usage))}</td>
                  {showBudget && (
                    <td className={cell}>
                      {row.budgetUsd != null ? (
                        // A model's own cap counts everything it serves, plan-covered or not.
                        <BudgetBar compact usedMicros={row.usage.costMicros} budgetUsd={row.budgetUsd} label={`${row.label}: model budget used`} />
                      ) : (
                        <span className="text-xs text-muted">No cap</span>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/* --------------------------------- budgets --------------------------------- */

function BudgetsEditor({
  hackathonId,
  totalBudgetUsd,
  perUserBudgetUsd,
  billedMicros,
  refresh,
}: {
  hackathonId: string;
  totalBudgetUsd: number | null;
  perUserBudgetUsd: number | null;
  billedMicros: number;
  refresh: () => Promise<void>;
}) {
  const { busy, error, run } = useRun(refresh);
  const [total, setTotal] = useState(dollarsText(totalBudgetUsd));
  const [each, setEach] = useState(dollarsText(perUserBudgetUsd));
  const [saved, setSaved] = useState(false);

  const totalValue = parseDollars(total);
  const eachValue = parseDollars(each);
  const totalInvalid = Number.isNaN(totalValue);
  const eachInvalid = Number.isNaN(eachValue);
  const changed = totalValue !== totalBudgetUsd || eachValue !== perUserBudgetUsd;
  const canSave = !totalInvalid && !eachInvalid && changed && busy === null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!canSave) return;
    setSaved(false);
    const ok = await run('budgets', () =>
      adminApi(`/${hackathonId}`, { method: 'PATCH', body: { settings: { totalBudgetUsd: totalValue, perUserBudgetUsd: eachValue } } }),
    );
    if (ok) setSaved(true);
  };

  const dollarField = (id: string, value: string, set: (v: string) => void, invalid: boolean) => (
    <div className="relative">
      <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">
        $
      </span>
      <TextInput
        id={id}
        inputMode="decimal"
        value={value}
        placeholder="No cap"
        className="pl-6 tabular-nums"
        aria-invalid={invalid ? true : undefined}
        onChange={(e) => {
          set(e.target.value);
          setSaved(false);
        }}
      />
    </div>
  );

  return (
    <Panel
      title="Budgets"
      description="These cap real money only: usage covered by a plan doesn't count. A cap for one model is set on the Models tab."
    >
      <form onSubmit={save} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Whole hackathon"
            htmlFor="hk-budget-total"
            error={totalInvalid ? 'Enter a dollar amount, or leave it empty for no cap.' : undefined}
            hint={`Empty means no cap. ${fmtMicros(billedMicros)} billed so far.`}
          >
            {dollarField('hk-budget-total', total, setTotal, totalInvalid)}
          </Field>
          <Field
            label="Each contestant, by default"
            htmlFor="hk-budget-each"
            error={eachInvalid ? 'Enter a dollar amount, or leave it empty for no cap.' : undefined}
            hint="Empty means no cap. One contestant's own budget is set from the Board."
          >
            {dollarField('hk-budget-each', each, setEach, eachInvalid)}
          </Field>
        </div>
        {totalValue != null && !totalInvalid && totalValue * 1_000_000 <= billedMicros && changed && (
          <Notice tone="warning">
            That is no more than what has been billed already, so models that cost real money will refuse new requests as soon as you save.
          </Notice>
        )}
        {error && (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        )}
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={!canSave}>
            {busy === 'budgets' && <Spinner />}
            Save budgets
          </Button>
          <span className="text-xs text-muted" role="status">
            {saved && !changed ? 'Saved.' : changed && !totalInvalid && !eachInvalid ? 'Not saved yet.' : ''}
          </span>
        </div>
      </form>
    </Panel>
  );
}
