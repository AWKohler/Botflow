'use client';

/**
 * The Models tab: the lineup contestants pick from (switched, reordered,
 * tested and hot-swapped while the event runs), a preview of their picker,
 * the hackathon's plan sign-ins, and the relay to the admin's computer.
 */
import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Building2,
  CheckCircle2,
  Copy,
  KeyRound,
  Laptop,
  Pencil,
  Plus,
  Server,
  Sparkles,
  Star,
  StarOff,
  Trash2,
  X,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import type { AdminModel } from '@/lib/hackathon/admin-types';
import { SOURCE_LABEL, type HackathonSource } from '@/lib/hackathon/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, SectionHeader } from '@/components/ui/card';
import { MenuItem, MenuSeparator } from '@/components/ui/menu';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/toast';
import { Meter } from '@/components/panel/ui';
import { HackathonGlyph } from '@/components/hackathon/glyph';
import { cn } from '@/lib/utils';
import type { AdminTabProps } from './dashboard';
import { adminApi, fmtMicros } from './data';
import { PlanConnections } from './connect-plans';
import { RelaySection } from './connect-relay';
import { ModelDialog, type ModelDialogMode } from './lineup-model-dialog';
import { AGENT_LABEL, ConfirmDialog, EFFORT_LABEL, RowMenu, Spinner, errorText } from './lineup-parts';

interface TestState {
  running: boolean;
  result?: { ok: boolean; message: string; latencyMs?: number; status?: number; sample?: string };
}

const WAYS: { source: HackathonSource; title: string; text: string; icon: LucideIcon }[] = [
  { source: 'platform', title: 'Botflow model', text: 'One of Botflow’s models on Botflow’s API key. Real money.', icon: Building2 },
  { source: 'claude-plan', title: 'Claude plan', text: 'The hackathon’s Claude sign-in, through Claude Code.', icon: Sparkles },
  { source: 'chatgpt-plan', title: 'ChatGPT plan', text: 'The hackathon’s ChatGPT sign-in, through Codex.', icon: KeyRound },
  { source: 'endpoint', title: 'Custom endpoint', text: 'Any server you name by address, key and model id.', icon: Server },
];

function hostOf(url: string | null): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

/** "Codex · ChatGPT plan · gpt-6.2-sol · medium effort" */
function servedLine(m: AdminModel): string {
  const host = m.source === 'endpoint' ? hostOf(m.endpointBaseUrl) : null;
  return [
    AGENT_LABEL[m.harness] ?? m.harness,
    `${SOURCE_LABEL[m.source] ?? m.source}${host ? ` (${host})` : ''}`,
    m.apiModelId || 'no model id',
    m.effort ? `${(EFFORT_LABEL[m.effort] ?? m.effort).toLowerCase()} effort` : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "412 ms, HTTP 200" */
function testMeta(result: NonNullable<TestState['result']>): string {
  return [
    typeof result.latencyMs === 'number' ? `${Math.round(result.latencyMs).toLocaleString('en-US')} ms` : null,
    typeof result.status === 'number' ? `HTTP ${result.status}` : null,
  ]
    .filter(Boolean)
    .join(', ');
}

function spendLine(m: AdminModel): string {
  const spent = fmtMicros(m.spentMicros ?? 0);
  if (m.funding === 'plan') return `${spent} covered by plan`;
  const unpriced = m.source === 'endpoint' && m.priceInput == null && m.priceCachedInput == null && m.priceOutput == null;
  return unpriced ? 'No prices set: counts as free' : `${spent} at list price`;
}

export function LineupTab({ hackathonId, detail, refresh }: AdminTabProps) {
  const { toast } = useToast();
  const models = useMemo(() => detail.models ?? [], [detail.models]);
  const settings = detail.hackathon.settings ?? {};
  const [enabledOverride, setEnabledOverride] = useState<Record<string, boolean>>({});
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null);
  const [tests, setTests] = useState<Record<string, TestState>>({});
  const [dialog, setDialog] = useState<ModelDialogMode | null>(null);
  const [removing, setRemoving] = useState<AdminModel | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [defaultBusy, setDefaultBusy] = useState(false);

  const ordered = useMemo(() => {
    if (!orderOverride) return models;
    const index = new Map(orderOverride.map((id, i) => [id, i]));
    return [...models].sort((a, b) => (index.get(a.id) ?? 1e6) - (index.get(b.id) ?? 1e6));
  }, [models, orderOverride]);

  const isOn = (m: AdminModel) => enabledOverride[m.id] ?? m.enabled;
  const on = ordered.filter(isOn);
  const pickedDefaultId = settings.defaultModelId ?? null;
  // The admin's pick while it is on; otherwise new threads start on the first one that is.
  const defaultId = on.find((m) => m.id === pickedDefaultId)?.id ?? on[0]?.id ?? null;
  const totalSpent = models.reduce((sum, m) => sum + (m.spentMicros ?? 0), 0);

  const toggle = async (m: AdminModel, next: boolean) => {
    setEnabledOverride((prev) => ({ ...prev, [m.id]: next }));
    try {
      await adminApi(`/${hackathonId}/models/${m.id}`, { method: 'PATCH', body: { enabled: next } });
      await refresh();
    } catch (err) {
      toast({ title: `Couldn’t switch ${m.label} ${next ? 'on' : 'off'}`, description: errorText(err) });
    } finally {
      setEnabledOverride((prev) => {
        const rest = { ...prev };
        delete rest[m.id];
        return rest;
      });
    }
  };

  const move = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (orderOverride || target < 0 || target >= ordered.length) return;
    const order = ordered.map((m) => m.id);
    [order[index], order[target]] = [order[target], order[index]];
    setOrderOverride(order);
    try {
      await adminApi(`/${hackathonId}/models`, { method: 'PUT', body: { order } });
      await refresh();
    } catch (err) {
      toast({ title: 'Couldn’t reorder the lineup', description: errorText(err) });
    } finally {
      setOrderOverride(null);
    }
  };

  const setDefault = async (id: string | null) => {
    setDefaultBusy(true);
    try {
      await adminApi(`/${hackathonId}`, { method: 'PATCH', body: { settings: { defaultModelId: id } } });
      await refresh();
    } catch (err) {
      toast({ title: 'Couldn’t change the default model', description: errorText(err) });
    } finally {
      setDefaultBusy(false);
    }
  };

  const test = async (m: AdminModel) => {
    setTests((prev) => ({ ...prev, [m.id]: { running: true } }));
    try {
      const result = await adminApi<NonNullable<TestState['result']>>(`/${hackathonId}/models/${m.id}`, { method: 'POST' });
      setTests((prev) => ({ ...prev, [m.id]: { running: false, result } }));
    } catch (err) {
      setTests((prev) => ({ ...prev, [m.id]: { running: false, result: { ok: false, message: errorText(err) } } }));
    }
  };

  const remove = async () => {
    if (!removing) return;
    setRemoveBusy(true);
    setRemoveError(null);
    try {
      await adminApi(`/${hackathonId}/models/${removing.id}`, { method: 'DELETE' });
      await refresh();
      toast({ title: `${removing.label} deleted`, description: 'Threads on it moved to the default model.' });
      setRemoving(null);
    } catch (err) {
      setRemoveError(errorText(err));
    } finally {
      setRemoveBusy(false);
    }
  };

  return (
    <div className="space-y-10">
      <section className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]">
        <div className="min-w-0">
          <SectionHeader
            title="Model lineup"
            description={
              models.length === 0
                ? 'The models contestants can pick in hackathon projects. You can change it at any time, also while the clock runs.'
                : `${on.length} of ${models.length} on · ${fmtMicros(totalSpent)} used so far at list price. Changes reach contestants within a few seconds; threads on a model that goes off move to the default.`
            }
            action={
              <Button onClick={() => setDialog({ kind: 'new' })}>
                <Plus className="h-4 w-4" strokeWidth={2} />
                Add model
              </Button>
            }
          />

          {models.length === 0 ? (
            <Card className="mt-4 p-5 sm:p-6">
              <h3 className="text-[15px] font-semibold text-fg">No models yet</h3>
              <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted">
                Until the lineup has a model that is on, contestants can’t run the agent in hackathon projects
                {settings.allowPersonalModels ? ' except with their own models' : ''}. There are four ways to add one:
              </p>
              <div className="mt-4 grid gap-2 sm:grid-cols-2">
                {WAYS.map((way) => {
                  const Icon = way.icon;
                  return (
                    <button
                      key={way.source}
                      type="button"
                      onClick={() => setDialog({ kind: 'new', source: way.source })}
                      className="flex items-start gap-3 rounded-xl border border-border bg-bg p-3 text-left transition-colors hover:border-border-strong hover:bg-elevated"
                    >
                      <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-elevated text-muted">
                        <Icon className="h-4 w-4" strokeWidth={1.75} />
                      </span>
                      <span className="min-w-0">
                        <span className="block text-sm font-medium text-fg">{way.title}</span>
                        <span className="mt-0.5 block text-xs leading-relaxed text-muted">{way.text}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </Card>
          ) : (
            <Card className="mt-4 overflow-visible">
              <ul className="divide-y divide-border">
                {ordered.map((m, index) => {
                  const active = isOn(m);
                  const toggling = m.id in enabledOverride;
                  const state = tests[m.id];
                  const budgetMicros = m.budgetUsd != null ? m.budgetUsd * 1_000_000 : null;
                  const isDefault = m.id === defaultId;
                  return (
                    <li key={m.id} className="p-4">
                      <div className="flex flex-wrap items-start gap-x-3 gap-y-3">
                        <div className="flex w-10 shrink-0 flex-col items-center gap-1 pt-1.5">
                          <Switch
                            checked={active}
                            onChange={(next) => void toggle(m, next)}
                            disabled={toggling}
                            aria-label={`${m.label}: ${active ? 'on' : 'off'}`}
                          />
                          <span className={cn('text-[11px] font-medium', active ? 'text-success' : 'text-muted')}>{active ? 'On' : 'Off'}</span>
                        </div>
                        <div
                          className={cn(
                            'flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-bg',
                            !active && 'opacity-50',
                          )}
                        >
                          <HackathonGlyph glyph={m.glyph} size={22} />
                        </div>
                        <div className="min-w-0 flex-1 basis-40">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className={cn('min-w-0 break-words text-sm font-semibold', active ? 'text-fg' : 'text-muted')}>{m.label}</span>
                            {isDefault && (
                              <Badge tone="accent" title={m.id === pickedDefaultId ? 'New threads start on this model.' : 'New threads start here because it is the first model that is on.'}>
                                Default
                              </Badge>
                            )}
                            {m.id === pickedDefaultId && !isDefault && <Badge tone="neutral">Default when on</Badge>}
                            {m.viaRelay && (
                              <Badge tone="info">
                                <Laptop className="h-3 w-3" /> Through your computer
                              </Badge>
                            )}
                          </div>
                          <p className="mt-0.5 break-words text-[13px] leading-relaxed text-muted">{servedLine(m)}</p>
                          {m.problem && (
                            <p className="mt-1.5 flex items-start gap-1.5 text-[13px] leading-relaxed text-warning">
                              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                              <span>
                                <span className="font-medium">Can’t answer right now.</span> {m.problem}
                              </span>
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                            <span className="tabular-nums">{spendLine(m)}</span>
                            {budgetMicros != null && (
                              <span className="flex items-center gap-2">
                                <span className="w-36">
                                  <Meter
                                    pct={budgetMicros > 0 ? ((m.spentMicros ?? 0) / budgetMicros) * 100 : 100}
                                  />
                                </span>
                                <span className="tabular-nums">of {fmtMicros(budgetMicros)}</span>
                              </span>
                            )}
                            {m.perUserBudgetUsd != null && <span className="tabular-nums">{fmtMicros(m.perUserBudgetUsd * 1_000_000)} per contestant</span>}
                          </div>
                        </div>
                        <div className="ml-auto flex shrink-0 items-center gap-1">
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Move ${m.label} up`}
                            disabled={index === 0 || orderOverride !== null}
                            onClick={() => void move(index, -1)}
                          >
                            <ArrowUp className="h-4 w-4" strokeWidth={1.75} />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={`Move ${m.label} down`}
                            disabled={index === ordered.length - 1 || orderOverride !== null}
                            onClick={() => void move(index, 1)}
                          >
                            <ArrowDown className="h-4 w-4" strokeWidth={1.75} />
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => void test(m)} disabled={state?.running}>
                            {state?.running && <Spinner />}
                            Test
                          </Button>
                          <Button variant="outline" size="sm" onClick={() => setDialog({ kind: 'edit', model: m })}>
                            <Pencil className="h-3.5 w-3.5" strokeWidth={1.75} />
                            Edit
                          </Button>
                          <RowMenu label={`More actions for ${m.label}`}>
                            {(close) => (
                              <>
                                {m.id === pickedDefaultId ? (
                                  <MenuItem
                                    disabled={defaultBusy}
                                    onClick={() => {
                                      close();
                                      void setDefault(null);
                                    }}
                                  >
                                    <StarOff className="h-4 w-4 text-muted" strokeWidth={1.75} />
                                    Stop being the default
                                  </MenuItem>
                                ) : (
                                  <MenuItem
                                    disabled={defaultBusy}
                                    onClick={() => {
                                      close();
                                      void setDefault(m.id);
                                    }}
                                  >
                                    <Star className="h-4 w-4 text-muted" strokeWidth={1.75} />
                                    Make default
                                  </MenuItem>
                                )}
                                <MenuItem
                                  onClick={() => {
                                    close();
                                    setDialog({ kind: 'duplicate', model: m });
                                  }}
                                >
                                  <Copy className="h-4 w-4 text-muted" strokeWidth={1.75} />
                                  Duplicate
                                </MenuItem>
                                <MenuSeparator />
                                <MenuItem
                                  tone="danger"
                                  onClick={() => {
                                    close();
                                    setRemoveError(null);
                                    setRemoving(m);
                                  }}
                                >
                                  <Trash2 className="h-4 w-4" strokeWidth={1.75} />
                                  Delete
                                </MenuItem>
                              </>
                            )}
                          </RowMenu>
                        </div>
                      </div>

                      {state && (state.running || state.result) && (
                        <div
                          role="status"
                          className={cn(
                            'mt-3 rounded-lg border px-3 py-2.5 text-[13px] leading-relaxed sm:ml-[3.25rem]',
                            state.running
                              ? 'border-border bg-elevated text-muted'
                              : state.result?.ok
                                ? 'border-success-border bg-success-soft text-success'
                                : 'border-danger-border bg-danger-soft text-danger',
                          )}
                        >
                          {state.running ? (
                            <span className="flex items-center gap-2">
                              <Spinner /> Sending one test request, the way a contestant’s agent would reach it…
                            </span>
                          ) : state.result ? (
                            <div className="flex items-start gap-2">
                              {state.result.ok ? <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> : <XCircle className="mt-0.5 h-4 w-4 shrink-0" />}
                              <div className="min-w-0 flex-1">
                                <p>
                                  <span className="font-medium">{state.result.ok ? 'Test passed. ' : 'Test failed. '}</span>
                                  {state.result.message}
                                  {testMeta(state.result) && <span className="tabular-nums"> ({testMeta(state.result)})</span>}
                                </p>
                                {state.result.sample && (
                                  <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-bg px-2.5 py-2 font-mono text-xs text-fg">
                                    {state.result.sample}
                                  </pre>
                                )}
                              </div>
                              <button
                                type="button"
                                aria-label="Dismiss test result"
                                onClick={() =>
                                  setTests((prev) => {
                                    const rest = { ...prev };
                                    delete rest[m.id];
                                    return rest;
                                  })
                                }
                                className="tap-44 -mr-1 shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ) : null}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </Card>
          )}
        </div>

        <aside className="min-w-0 xl:sticky xl:top-28">
          <SectionHeader title="What contestants see" description="The model picker in a hackathon project, right now." />
          <Card className="mt-4 p-1.5">
            {on.length === 0 ? (
              <p className="px-3 py-6 text-center text-[13px] leading-relaxed text-muted">
                {settings.allowPersonalModels
                  ? 'No hackathon model is on. Contestants see only their own models.'
                  : 'No model is on. Contestants can’t run the agent in hackathon projects.'}
              </p>
            ) : (
              <ul>
                {on.map((m) => (
                  <li key={m.id} className={cn('flex items-start gap-2.5 rounded-lg px-2.5 py-2', m.id === defaultId && 'bg-elevated')}>
                    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                      <HackathonGlyph glyph={m.glyph} size={18} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="break-words text-[13px] font-medium text-fg">{m.label}</span>
                        {m.id === defaultId && <span className="text-[11px] text-muted">new threads start here</span>}
                      </span>
                      {m.description && <span className="mt-0.5 block break-words text-xs leading-relaxed text-muted">{m.description}</span>}
                      {m.problem && (
                        <span className="mt-0.5 flex items-center gap-1 text-[11px] text-warning">
                          <AlertTriangle className="h-3 w-3 shrink-0" /> Listed, but it can’t answer right now
                        </span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <p className="mt-2 text-xs leading-relaxed text-muted">
            {settings.allowPersonalModels
              ? 'Models they can run with their own sign-in or API key appear below these (allowed in Settings).'
              : 'Only these. Contestants’ own models are hidden in hackathon projects (change it in Settings).'}
          </p>
        </aside>
      </section>

      <section>
        <SectionHeader
          title="Connections"
          description="The hackathon’s own sign-ins, separate from your personal account. They only serve lineup models set to use them."
        />
        <div className="mt-4">
          <PlanConnections hackathonId={hackathonId} detail={detail} refresh={refresh} />
        </div>
      </section>

      <RelaySection hackathonId={hackathonId} detail={detail} refresh={refresh} />

      <ModelDialog mode={dialog} hackathonId={hackathonId} detail={detail} onClose={() => setDialog(null)} onSaved={refresh} />

      <ConfirmDialog
        open={removing !== null}
        title={`Delete ${removing?.label ?? 'this model'}?`}
        description={
          removing && removing.id === defaultId && on.length === 1
            ? 'It is the only model that is on. Threads on it have nothing to move to until you switch another one on.'
            : 'Threads on it move to the default model from their next request.'
        }
        confirmLabel="Delete model"
        busy={removeBusy}
        error={removeError}
        onConfirm={() => void remove()}
        onClose={() => setRemoving(null)}
      />
    </div>
  );
}
