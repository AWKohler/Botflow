'use client';

/**
 * The Settings tab: what contestants read, the length of the build window,
 * who may join, which models they may use, budgets, what new projects may
 * be (platforms, backends), the Convex account for their databases, the
 * Macs that run their simulators, and deleting the hackathon.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useRouter } from 'next/navigation';
import { Ban, CheckCircle2, Database, Globe, Layers, ListChecks, Smartphone } from 'lucide-react';
import {
  BACKEND_POLICY_LABEL,
  PLATFORMS_LABEL,
  STATUS_LABEL,
  effectiveStatus,
  hackathonBackendOf,
  hackathonPlatformsOf,
  type HackathonBackendPolicy,
  type HackathonPlatforms,
} from '@/lib/hackathon/shared';
import { isSwiftPlatformEnabled } from '@/lib/project-platform';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, TextArea, TextInput } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { useToast } from '@/components/ui/toast';
import { Meter } from '@/components/panel/ui';
import type { AdminTabProps } from './dashboard';
import { adminApi, fmtMicros } from './data';
import {
  ChoiceCards,
  ConfirmDialog,
  MoneyInput,
  Panel,
  SettingRow,
  Spinner,
  errorText,
  numberOrNull,
  numberText,
  useDraft,
  useInstantChoice,
  useInstantToggle,
  type ChoiceOption,
} from './lineup-parts';
import { SimHostsPanel } from './sim-hosts-panel';

const MIN_MINUTES = 5;
const MAX_MINUTES = 7 * 24 * 60;

const CONVEX_ERRORS: Record<string, string> = {
  invalid_state: 'The sign-in expired or was started from another account. Try again.',
  no_code: 'Convex didn’t finish the sign-in. Try again.',
  token_exchange: 'Convex didn’t accept the sign-in. Try again.',
  server: 'The connection couldn’t be saved. Try again.',
};

const BACKEND_OPTIONS: readonly ChoiceOption<HackathonBackendPolicy>[] = [
  { value: 'optional', title: BACKEND_POLICY_LABEL.optional, icon: ListChecks, description: 'Each project gets a backend unless its contestant picks none.' },
  { value: 'required', title: BACKEND_POLICY_LABEL.required, icon: Database, description: 'Every project gets one. “No backend” isn’t offered.' },
  { value: 'off', title: BACKEND_POLICY_LABEL.off, icon: Ban, description: 'Frontend only: no database, no server functions.' },
];

/** "3 hours", "1 hour 30 minutes", "45 minutes". */
function lengthText(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const parts = [h > 0 ? `${h} ${h === 1 ? 'hour' : 'hours'}` : null, m > 0 || h === 0 ? `${m} ${m === 1 ? 'minute' : 'minutes'}` : null];
  return parts.filter(Boolean).join(' ');
}

/** Save and Discard for one section, shown with what went wrong. */
function SaveRow({
  dirty,
  saving,
  error,
  onDiscard,
  label = 'Save',
  note,
}: {
  dirty: boolean;
  saving: boolean;
  error: string | null;
  onDiscard: () => void;
  label?: string;
  note?: ReactNode;
}) {
  return (
    <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button type="submit" disabled={!dirty || saving}>
        {saving && <Spinner />}
        {label}
      </Button>
      {dirty && !saving && (
        <Button variant="ghost" onClick={onDiscard}>
          Discard
        </Button>
      )}
      {error ? (
        <span role="alert" className="text-[13px] text-danger">
          {error}
        </span>
      ) : dirty ? (
        <span className="text-xs text-muted">Unsaved changes</span>
      ) : note ? (
        <span className="text-xs text-muted">{note}</span>
      ) : null}
    </div>
  );
}

export function SettingsTab({ hackathonId, detail, live, refresh }: AdminTabProps) {
  const { toast } = useToast();
  const router = useRouter();
  const uid = useId();
  // The board refreshes more often than the setup payload, so its copy is the fresher one.
  const hackathon = live?.hackathon ?? detail.hackathon;
  const settings = hackathon.settings ?? {};
  const status = effectiveStatus(hackathon);
  const patch = (body: Record<string, unknown>) => adminApi(`/${hackathonId}`, { method: 'PATCH', body });
  const notSaved = (message: string) => toast({ title: 'Not saved', description: message });

  /* --------------------------------- details -------------------------------- */

  const details = useDraft({ name: hackathon.name ?? '', tagline: hackathon.tagline ?? '', brief: hackathon.brief ?? '' });
  const [detailsSaving, setDetailsSaving] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const saveDetails = async (e: FormEvent) => {
    e.preventDefault();
    const name = details.value.name.trim();
    if (!name) {
      setDetailsError('Give the hackathon a name.');
      return;
    }
    setDetailsSaving(true);
    setDetailsError(null);
    try {
      const body: Record<string, unknown> = {};
      if (name !== hackathon.name) body.name = name;
      if (details.value.tagline.trim() !== (hackathon.tagline ?? '')) body.tagline = details.value.tagline.trim() || null;
      if (details.value.brief !== (hackathon.brief ?? '')) body.brief = details.value.brief.trim() ? details.value.brief : null;
      if (Object.keys(body).length > 0) await patch(body);
      await refresh();
      details.reset();
      toast({ title: 'Details saved', description: 'Contestants see the change within a few seconds.' });
    } catch (err) {
      setDetailsError(errorText(err));
    } finally {
      setDetailsSaving(false);
    }
  };

  /* -------------------------------- schedule -------------------------------- */

  const canSetLength = status === 'draft' || status === 'open';
  const total = Math.max(0, Math.round(hackathon.durationMinutes ?? 0));
  const length = useDraft({ hours: String(Math.floor(total / 60)), minutes: String(total % 60) });
  const [lengthSaving, setLengthSaving] = useState(false);
  const [lengthError, setLengthError] = useState<string | null>(null);
  const saveLength = async (e: FormEvent) => {
    e.preventDefault();
    const hours = numberOrNull(length.value.hours) ?? 0;
    const minutes = numberOrNull(length.value.minutes) ?? 0;
    const next = hours * 60 + minutes;
    if (!Number.isInteger(next) || hours < 0 || minutes < 0 || next < MIN_MINUTES || next > MAX_MINUTES) {
      setLengthError('Enter whole hours and minutes, between 5 minutes and 7 days in all.');
      return;
    }
    setLengthSaving(true);
    setLengthError(null);
    try {
      if (next !== total) await patch({ durationMinutes: next });
      await refresh();
      length.reset();
      toast({ title: 'Length saved', description: `The build window is ${lengthText(next)}.` });
    } catch (err) {
      setLengthError(errorText(err));
    } finally {
      setLengthSaving(false);
    }
  };

  /* ---------------------------------- entry --------------------------------- */

  const joins = useInstantToggle(
    Boolean(hackathon.joinsOpen),
    async (next) => {
      await patch({ joinsOpen: next });
      await refresh();
    },
    notSaved,
  );
  const cap = useDraft(numberText(hackathon.maxParticipants));
  const [capSaving, setCapSaving] = useState(false);
  const [capError, setCapError] = useState<string | null>(null);
  const saveCap = async (e: FormEvent) => {
    e.preventDefault();
    const next = numberOrNull(cap.value);
    if (next !== null && (!Number.isInteger(next) || next < 1 || next > 10_000)) {
      setCapError('Enter a whole number between 1 and 10,000, or leave it empty for no limit.');
      return;
    }
    setCapSaving(true);
    setCapError(null);
    try {
      await patch({ maxParticipants: next });
      await refresh();
      cap.reset();
    } catch (err) {
      setCapError(errorText(err));
    } finally {
      setCapSaving(false);
    }
  };

  /* ---------------------------------- models -------------------------------- */

  const personal = useInstantToggle(
    Boolean(settings.allowPersonalModels),
    async (next) => {
      await patch({ settings: { allowPersonalModels: next } });
      await refresh();
    },
    notSaved,
  );

  /* --------------------------------- budgets -------------------------------- */

  const budgets = useDraft({ total: numberText(settings.totalBudgetUsd), perUser: numberText(settings.perUserBudgetUsd) });
  const [budgetSaving, setBudgetSaving] = useState(false);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const saveBudgets = async (e: FormEvent) => {
    e.preventDefault();
    const totalUsd = numberOrNull(budgets.value.total);
    const perUserUsd = numberOrNull(budgets.value.perUser);
    const bad = (v: number | null) => v !== null && (!Number.isFinite(v) || v < 0 || v > 1_000_000);
    if (bad(totalUsd) || bad(perUserUsd)) {
      setBudgetError('Enter dollar amounts, or leave a field empty for no cap.');
      return;
    }
    setBudgetSaving(true);
    setBudgetError(null);
    try {
      await patch({ settings: { totalBudgetUsd: totalUsd, perUserBudgetUsd: perUserUsd } });
      await refresh();
      budgets.reset();
      toast({ title: 'Budgets saved' });
    } catch (err) {
      setBudgetError(errorText(err));
    } finally {
      setBudgetSaving(false);
    }
  };
  const billedMicros = live?.totals?.billedMicros ?? null;
  const totalBudgetMicros = settings.totalBudgetUsd != null ? settings.totalBudgetUsd * 1_000_000 : null;

  /* ------------------------------- new projects ------------------------------ */

  const swiftOnDeployment = isSwiftPlatformEnabled();
  const platforms = useInstantChoice<HackathonPlatforms>(
    hackathonPlatformsOf(settings),
    async (next) => {
      await patch({ settings: { platforms: next } });
      await refresh();
    },
    notSaved,
  );
  const backendPolicy = useInstantChoice<HackathonBackendPolicy>(
    hackathonBackendOf(settings),
    async (next) => {
      await patch({ settings: { backend: next } });
      await refresh();
    },
    notSaved,
  );
  const platformOptions: readonly ChoiceOption<HackathonPlatforms>[] = [
    { value: 'both', title: PLATFORMS_LABEL.both, icon: Layers, description: 'Contestants pick for each project.' },
    { value: 'web', title: PLATFORMS_LABEL.web, icon: Globe, description: 'Web apps only.' },
    { value: 'swift', title: PLATFORMS_LABEL.swift, icon: Smartphone, description: 'Native iOS apps only.' },
  ];

  /* ---------------------------------- convex -------------------------------- */

  const convex = detail.connections?.convex ?? { connected: false, team: null };
  const [convexConnecting, setConvexConnecting] = useState(false);
  const [convexConfirm, setConvexConfirm] = useState(false);
  const [convexBusy, setConvexBusy] = useState(false);
  const [convexError, setConvexError] = useState<string | null>(null);
  const convexMode = useInstantToggle(
    settings.convexMode === 'hackathon',
    async (next) => {
      await patch({ settings: { convexMode: next ? 'hackathon' : 'byoc' } });
      await refresh();
    },
    notSaved,
  );

  const connectConvex = async () => {
    setConvexConnecting(true);
    try {
      const returnTo = `/hackathon-admin/${hackathonId}?tab=settings`;
      const res = await fetch(`/api/oauth/convex/start?hackathon=${encodeURIComponent(hackathonId)}&return_to=${encodeURIComponent(returnTo)}`, {
        cache: 'no-store',
      });
      const data = (await res.json().catch(() => ({}))) as { authUrl?: string; error?: string };
      if (!res.ok || !data.authUrl) throw new Error(data.error ?? 'Convex sign-in couldn’t be started. Try again.');
      window.location.href = data.authUrl;
    } catch (err) {
      toast({ title: 'Convex not connected', description: errorText(err) });
      setConvexConnecting(false);
    }
  };

  const disconnectConvex = async () => {
    setConvexBusy(true);
    setConvexError(null);
    try {
      await adminApi(`/${hackathonId}/connections`, { body: { provider: 'convex', action: 'disconnect' } });
      await refresh();
      setConvexConfirm(false);
      toast({ title: 'Convex disconnected', description: 'Existing projects keep their databases.' });
    } catch (err) {
      setConvexError(errorText(err));
    } finally {
      setConvexBusy(false);
    }
  };

  // Coming back from Convex: say how it went, then clean the address.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const url = new URL(window.location.href);
    const connected = url.searchParams.get('convex_connected');
    const failed = url.searchParams.get('convex_error');
    if (!connected && !failed) return;
    url.searchParams.delete('convex_connected');
    url.searchParams.delete('convex_error');
    window.history.replaceState(null, '', url);
    if (connected) {
      toast({ title: 'Convex connected', description: 'New hackathon projects can get a database on this account.' });
      void refreshRef.current();
    } else {
      toast({ title: 'Convex not connected', description: CONVEX_ERRORS[failed ?? ''] ?? 'The sign-in didn’t finish. Try again.' });
    }
  }, [toast]);

  /* ---------------------------------- delete -------------------------------- */

  const running = status === 'live' || status === 'paused';
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const nameMatches = typed.trim() === (hackathon.name ?? '').trim();
  const deleteHackathon = async () => {
    if (!nameMatches || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await adminApi(`/${hackathonId}`, { method: 'DELETE' });
      toast({ title: 'Hackathon deleted' });
      router.push('/hackathon-admin');
    } catch (err) {
      setDeleteError(errorText(err));
      setDeleting(false);
    }
  };

  const briefLength = details.value.brief.length;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <Panel title="Details" description="What contestants see on their Hackathon page.">
        <form onSubmit={saveDetails} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor={`${uid}-name`}>
              <TextInput
                id={`${uid}-name`}
                value={details.value.name}
                maxLength={80}
                onChange={(e) => {
                  details.set({ ...details.value, name: e.target.value });
                  setDetailsError(null);
                }}
              />
            </Field>
            <Field label="Tagline" htmlFor={`${uid}-tagline`} hint="Optional. One line under the name.">
              <TextInput
                id={`${uid}-tagline`}
                value={details.value.tagline}
                maxLength={160}
                onChange={(e) => details.set({ ...details.value, tagline: e.target.value })}
                placeholder="Build something people want to show their friends"
              />
            </Field>
          </div>
          <Field
            label="Brief"
            htmlFor={`${uid}-brief`}
            hint={`The theme, the rules and the prizes. Plain text or Markdown. ${briefLength.toLocaleString('en-US')} of 20,000 characters.`}
          >
            <TextArea
              id={`${uid}-brief`}
              value={details.value.brief}
              maxLength={20_000}
              rows={14}
              onChange={(e) => details.set({ ...details.value, brief: e.target.value })}
              placeholder={'## Theme\n\n## Rules\n\n## Prizes'}
              className="min-h-64 font-mono text-[13px]"
            />
          </Field>
          <SaveRow
            dirty={details.dirty}
            saving={detailsSaving}
            error={detailsError}
            onDiscard={() => {
              details.reset();
              setDetailsError(null);
            }}
            label="Save details"
          />
        </form>
      </Panel>

      <Panel title="Schedule" description="How long contestants have to build once you start the clock.">
        {canSetLength ? (
          <form onSubmit={saveLength}>
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Hours" htmlFor={`${uid}-hours`} className="w-24">
                <TextInput
                  id={`${uid}-hours`}
                  inputMode="numeric"
                  value={length.value.hours}
                  onChange={(e) => {
                    length.set({ ...length.value, hours: e.target.value });
                    setLengthError(null);
                  }}
                  className="tabular-nums"
                />
              </Field>
              <Field label="Minutes" htmlFor={`${uid}-minutes`} className="w-24">
                <TextInput
                  id={`${uid}-minutes`}
                  inputMode="numeric"
                  value={length.value.minutes}
                  onChange={(e) => {
                    length.set({ ...length.value, minutes: e.target.value });
                    setLengthError(null);
                  }}
                  className="tabular-nums"
                />
              </Field>
            </div>
            <SaveRow
              dirty={length.dirty}
              saving={lengthSaving}
              error={lengthError}
              onDiscard={() => {
                length.reset();
                setLengthError(null);
              }}
              label="Save length"
              note="Between 5 minutes and 7 days."
            />
          </form>
        ) : (
          <div className="rounded-lg border border-border bg-bg px-3 py-2.5">
            <div className="text-sm font-medium tabular-nums text-fg">{lengthText(total)}</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
              The clock has started, so the length is fixed here. Use Control → add or remove time.
            </p>
          </div>
        )}
      </Panel>

      <Panel title="Entry" description="Who can join with the code.">
        <div className="space-y-5">
          <SettingRow
            title="Taking new contestants"
            description={
              joins.checked
                ? 'Anyone with the join code can enter while the hackathon is visible.'
                : 'The code is refused. People already in stay in.'
            }
            control={<Switch checked={joins.checked} onChange={joins.onChange} disabled={joins.busy} aria-label="Taking new contestants" />}
          />
          <form onSubmit={saveCap} className="border-t border-border pt-4">
            <Field label="Maximum contestants" htmlFor={`${uid}-cap`} hint="Empty means no limit." className="max-w-xs">
              <TextInput
                id={`${uid}-cap`}
                inputMode="numeric"
                value={cap.value}
                onChange={(e) => {
                  cap.set(e.target.value);
                  setCapError(null);
                }}
                placeholder="No limit"
                className="tabular-nums"
              />
            </Field>
            <SaveRow
              dirty={cap.dirty}
              saving={capSaving}
              error={capError}
              onDiscard={() => {
                cap.reset();
                setCapError(null);
              }}
              label="Save limit"
            />
          </form>
        </div>
      </Panel>

      <Panel title="Models" description="What contestants may run in their hackathon projects. The lineup itself is on the Models tab.">
        <SettingRow
          title="Contestants may also use their own models"
          description={
            <>
              <span className={personal.checked ? undefined : 'font-medium text-fg'}>Off:</span> hackathon projects only run the lineup, so everyone builds
              with the same models.
              <br />
              <span className={personal.checked ? 'font-medium text-fg' : undefined}>On:</span> models they can run with their own Claude or ChatGPT sign-in or their own API keys appear in the picker
              too, next to the lineup. Nothing else does: no Botflow-credit models.
            </>
          }
          control={
            <Switch
              checked={personal.checked}
              onChange={personal.onChange}
              disabled={personal.busy}
              aria-label="Contestants may also use their own models"
            />
          }
        />
      </Panel>

      <Panel
        title="Budgets"
        description="Caps on real money: usage billed to Botflow’s API key or a custom endpoint’s list price. Usage a Claude or ChatGPT plan covers doesn’t count here."
      >
        <form onSubmit={saveBudgets}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Whole hackathon" htmlFor={`${uid}-total`} hint="When it is used up, billed models stop for everyone.">
              <MoneyInput
                id={`${uid}-total`}
                value={budgets.value.total}
                onChange={(v) => {
                  budgets.set({ ...budgets.value, total: v });
                  setBudgetError(null);
                }}
              />
            </Field>
            <Field
              label="Per contestant, by default"
              htmlFor={`${uid}-peruser`}
              hint="Each contestant’s share. A budget set for one contestant on the Usage tab replaces it."
            >
              <MoneyInput
                id={`${uid}-peruser`}
                value={budgets.value.perUser}
                onChange={(v) => {
                  budgets.set({ ...budgets.value, perUser: v });
                  setBudgetError(null);
                }}
              />
            </Field>
          </div>
          {billedMicros != null && (
            <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted">
              <span className="tabular-nums">
                {fmtMicros(billedMicros)} billed so far{totalBudgetMicros != null ? ` of ${fmtMicros(totalBudgetMicros)}` : ''}
              </span>
              {totalBudgetMicros != null && (
                <span className="w-40">
                  <Meter pct={totalBudgetMicros > 0 ? (billedMicros / totalBudgetMicros) * 100 : 100} />
                </span>
              )}
            </div>
          )}
          <SaveRow
            dirty={budgets.dirty}
            saving={budgetSaving}
            error={budgetError}
            onDiscard={() => {
              budgets.reset();
              setBudgetError(null);
            }}
            label="Save budgets"
            note="Empty means no cap. Each lineup model can also have its own budget."
          />
        </form>
      </Panel>

      <Panel
        title="New projects"
        description="What contestants can start from the hackathon page. Changes apply to the next project anyone starts; existing projects keep what they have."
      >
        <div className="space-y-6">
          <div>
            <div className="text-sm font-medium text-fg">Platforms</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
              A hackathon that allows Swift gives its contestants Swift projects, whatever their plan.
            </p>
            <ChoiceCards
              className="mt-3"
              label="Platforms contestants can build for"
              options={platformOptions}
              value={platforms.value}
              onChange={platforms.onChange}
            />
            {!swiftOnDeployment && platforms.value !== 'web' && (
              <Notice tone="warning" className="mt-3">
                Swift is switched off on this deployment, so contestants only see Web
                {platforms.value === 'swift' ? ', and with Swift only they can’t start a project at all' : ''}.
              </Notice>
            )}
          </div>
          <div>
            <div className="text-sm font-medium text-fg">Backends</div>
            <p className="mt-0.5 text-[13px] leading-relaxed text-muted">
              A Convex database and server functions for each project. Where they’re created is set under Convex below.
            </p>
            <ChoiceCards
              className="mt-3"
              label="Backends for new projects"
              options={BACKEND_OPTIONS}
              value={backendPolicy.value}
              onChange={backendPolicy.onChange}
            />
          </div>
        </div>
      </Panel>

      <Panel
        title="Convex"
        description="Databases for contestants’ projects. A Convex account connected here belongs to the hackathon, not to your personal account."
        action={
          convex.connected ? (
            <Badge tone="success">
              <CheckCircle2 className="h-3 w-3" /> Connected
            </Badge>
          ) : (
            <Badge tone="neutral">Not connected</Badge>
          )
        }
      >
        <div className="space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-bg px-3 py-2.5">
            <div className="min-w-0 text-[13px] leading-relaxed">
              {convex.connected ? (
                <>
                  <span className="text-muted">Team </span>
                  <span className="break-all font-medium text-fg">{convex.team ?? 'unknown'}</span>
                </>
              ) : (
                <span className="text-muted">Connect the Convex team that should hold the hackathon’s databases.</span>
              )}
            </div>
            {convex.connected ? (
              <Button variant="outline" size="sm" onClick={() => setConvexConfirm(true)}>
                Disconnect
              </Button>
            ) : (
              <Button variant="secondary" size="sm" onClick={() => void connectConvex()} disabled={convexConnecting}>
                {convexConnecting && <Spinner />}
                Connect Convex
              </Button>
            )}
          </div>
          <SettingRow
            title="Create every hackathon project’s database on this account"
            description={
              <>
                <span className={convexMode.checked ? 'font-medium text-fg' : undefined}>On:</span> every contestant’s database goes here, with nothing
                to connect. Their own Convex accounts and plans don’t apply.
                <br />
                <span className={convexMode.checked ? undefined : 'font-medium text-fg'}>Off:</span> contestants use Botflow’s usual options: their
                plan’s managed backend, or connecting their own account.
              </>
            }
            control={
              <Switch
                checked={convexMode.checked}
                onChange={convexMode.onChange}
                // Without an account it can only be switched off.
                disabled={convexMode.busy || (!convex.connected && !convexMode.checked)}
                aria-label="Create every hackathon project’s database on this Convex account"
              />
            }
          />
          {!convex.connected && !convexMode.checked && <p className="text-xs text-muted">Connect Convex to switch this on.</p>}
          {backendPolicy.value === 'off' ? (
            <Notice>Backends are off for this hackathon (New projects, above), so this has no effect.</Notice>
          ) : (
            !convex.connected &&
            convexMode.checked &&
            (backendPolicy.value === 'required' ? (
              <Notice tone="danger">
                Every project needs a backend and no Convex account is connected, so contestants can’t start projects at all. Connect one, or
                switch this off.
              </Notice>
            ) : (
              <Notice tone="warning">
                No Convex account is connected, so contestants can only start projects without a backend. Connect one, or switch this off.
              </Notice>
            ))
          )}
        </div>
      </Panel>

      <SimHostsPanel
        hosts={detail.simHosts ?? []}
        linkToHosts={detail.viewerIsOwner}
        picked={settings.simHosts ?? []}
        swiftAllowed={swiftOnDeployment && platforms.value !== 'web'}
        save={async (simHosts, acknowledgeUnsecured) => {
          await patch({ settings: { simHosts }, ...(acknowledgeUnsecured ? { acknowledgeUnsecured: true } : {}) });
          await refresh();
        }}
        onError={notSaved}
      />

      <Panel tone="danger" title="Danger zone">
        <SettingRow
          title="Delete this hackathon"
          description={
            running
              ? `It is ${STATUS_LABEL[status].toLowerCase()}. End the hackathon before deleting it.`
              : 'Removes the hackathon, its lineup, contestants, scores and awards. Contestants keep their projects. This can’t be undone.'
          }
          control={
            <Button
              variant="danger-outline"
              disabled={running}
              onClick={() => {
                setTyped('');
                setDeleteError(null);
                setDeleteOpen(true);
              }}
            >
              Delete
            </Button>
          }
        />
      </Panel>

      <ConfirmDialog
        open={convexConfirm}
        title="Disconnect Convex?"
        description="Existing projects keep their databases. New hackathon projects stop getting one here until you connect an account again."
        confirmLabel="Disconnect"
        busy={convexBusy}
        error={convexError}
        onConfirm={() => void disconnectConvex()}
        onClose={() => {
          setConvexConfirm(false);
          setConvexError(null);
        }}
      />

      <Dialog
        open={deleteOpen}
        onClose={deleting ? () => {} : () => setDeleteOpen(false)}
        title="Delete this hackathon?"
        description="Its lineup, contestants, scores and awards are removed. Contestants keep their projects. This can’t be undone."
        size="sm"
        footer={
          <>
            <Button variant="outline" onClick={() => setDeleteOpen(false)} disabled={deleting}>
              Cancel
            </Button>
            <Button variant="danger" onClick={() => void deleteHackathon()} disabled={!nameMatches || deleting}>
              {deleting && <Spinner />}
              Delete hackathon
            </Button>
          </>
        }
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void deleteHackathon();
          }}
        >
          <Field
            label={
              <>
                Type <span className="select-all font-semibold">{hackathon.name}</span> to confirm
              </>
            }
            htmlFor={`${uid}-confirm`}
            error={deleteError}
          >
            <TextInput id={`${uid}-confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus />
          </Field>
        </form>
      </Dialog>
    </div>
  );
}
