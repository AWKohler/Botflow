'use client';

/**
 * Add, edit or duplicate a lineup entry: where it is served from, which model
 * and agent, how contestants see it, and its limits. Checked with the same
 * rules the server uses before anything is sent.
 */
import { useId, useRef, useState, type ReactNode } from 'react';
import { Building2, KeyRound, Server, Sparkles, type LucideIcon } from 'lucide-react';
import type { AgentBackend } from '@/lib/agent/backend-resolution';
import { PROVIDER_DISPLAY_NAME, type EffortLevel, type Provider } from '@/lib/agent/models';
import type { AdminDetailResponse, AdminModel, BotflowModelOption } from '@/lib/hackathon/admin-types';
import {
  EFFORT_LEVELS,
  GLYPH_ICONS,
  HARNESS_PROTOCOL,
  harnessesFor,
  validateHackathonModelInput,
  type HackathonModelInput,
  type HackathonSource,
} from '@/lib/hackathon/shared';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Select, TextArea, TextInput } from '@/components/ui/field';
import { Switch } from '@/components/ui/switch';
import { Tabs } from '@/components/ui/tabs';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { ApiError, adminApi, fmtTokens } from './data';
import { GlyphPicker } from './lineup-glyph-picker';
import {
  AGENT_LABEL,
  AGENT_PATH,
  EFFORT_LABEL,
  MoneyInput,
  SettingRow,
  Spinner,
  errorText,
  numberOrNull,
  numberText,
} from './lineup-parts';

export type ModelDialogMode =
  | { kind: 'new'; source?: HackathonSource }
  | { kind: 'edit'; model: AdminModel }
  /** A new entry prefilled from another; its endpoint key is not copied. */
  | { kind: 'duplicate'; model: AdminModel };

const OTHER = '__other';

interface FormState {
  source: HackathonSource | null;
  /** A Botflow model id, or "" when none is picked. */
  baseModelId: string;
  /** A plan serving a model id typed by hand instead of one from the list. */
  customModel: boolean;
  apiModelId: string;
  harness: AgentBackend;
  effort: EffortLevel | '';
  label: string;
  /** The name still follows the model picked (until the admin types one). */
  labelAuto: boolean;
  description: string;
  glyph: string;
  glyphAuto: boolean;
  endpointBaseUrl: string;
  endpointApiKey: string;
  removeKey: boolean;
  contextTokens: string;
  supportsImages: boolean;
  priceInput: string;
  priceCachedInput: string;
  priceOutput: string;
  viaRelay: boolean;
  budgetUsd: string;
  perUserBudgetUsd: string;
  enabled: boolean;
}

const SOURCE_CARDS: { source: HackathonSource; title: string; pays: string; icon: LucideIcon }[] = [
  { source: 'platform', title: 'Botflow model', pays: 'Botflow’s API key pays. Real money, so give it a budget.', icon: Building2 },
  { source: 'claude-plan', title: 'Claude plan', pays: 'The hackathon’s Claude sign-in pays. Nothing is billed.', icon: Sparkles },
  { source: 'chatgpt-plan', title: 'ChatGPT plan', pays: 'The hackathon’s ChatGPT sign-in pays. Nothing is billed.', icon: KeyRound },
  { source: 'endpoint', title: 'Custom endpoint', pays: 'Whoever runs the server you name pays.', icon: Server },
];

function planVendor(source: HackathonSource | null): Provider | null {
  return source === 'claude-plan' ? 'anthropic' : source === 'chatgpt-plan' ? 'openai' : null;
}

function modelsFor(source: HackathonSource | null, all: BotflowModelOption[]): BotflowModelOption[] {
  if (source === 'platform') return all;
  const vendor = planVendor(source);
  return vendor ? all.filter((m) => m.provider === vendor) : [];
}

/** The vendor's own agent where there is one; OpenCode otherwise. */
function defaultHarness(source: HackathonSource, baseModelId: string | null): AgentBackend {
  const options = harnessesFor(source, baseModelId);
  if (source === 'endpoint') return 'opencode';
  return options.find((h) => h !== 'opencode') ?? options[0] ?? 'opencode';
}

function suggestedLabel(f: FormState, base: BotflowModelOption | null): string {
  const plan = planVendor(f.source) !== null;
  const name = base?.displayName ?? f.apiModelId.trim();
  if (!name) return '';
  return (plan ? `Free: ${name}` : name).slice(0, 60);
}

function suggestedGlyph(f: FormState, base: BotflowModelOption | null): string {
  const provider = base?.provider ?? planVendor(f.source);
  return provider && (GLYPH_ICONS as readonly string[]).includes(provider) ? `icon:${provider}` : '';
}

function emptyForm(): FormState {
  return {
    source: null,
    baseModelId: '',
    customModel: false,
    apiModelId: '',
    harness: 'opencode',
    effort: '',
    label: '',
    labelAuto: true,
    description: '',
    glyph: '',
    glyphAuto: true,
    endpointBaseUrl: 'https://',
    endpointApiKey: '',
    removeKey: false,
    contextTokens: '',
    supportsImages: true,
    priceInput: '',
    priceCachedInput: '',
    priceOutput: '',
    viaRelay: false,
    budgetUsd: '',
    perUserBudgetUsd: '',
    enabled: true,
  };
}

function formFromModel(model: AdminModel, all: BotflowModelOption[], copy: boolean): FormState {
  const base = model.source !== 'endpoint' && model.baseModelId ? all.find((m) => m.id === model.baseModelId) ?? null : null;
  return {
    source: model.source,
    baseModelId: base?.id ?? '',
    customModel: model.source !== 'platform' && model.source !== 'endpoint' && !base,
    apiModelId: model.apiModelId ?? '',
    harness: model.harness,
    effort: model.effort ?? '',
    label: copy ? `${model.label} copy`.slice(0, 60) : model.label,
    labelAuto: false,
    description: model.description ?? '',
    glyph: model.glyph ?? '',
    glyphAuto: false,
    endpointBaseUrl: model.endpointBaseUrl ?? 'https://',
    endpointApiKey: '',
    removeKey: false,
    // A Botflow model brings its own context size; only entries without one carry theirs.
    contextTokens: base ? '' : numberText(model.contextTokens),
    supportsImages: model.supportsImages,
    priceInput: numberText(model.priceInput),
    priceCachedInput: numberText(model.priceCachedInput),
    priceOutput: numberText(model.priceOutput),
    viaRelay: model.viaRelay,
    budgetUsd: numberText(model.budgetUsd),
    perUserBudgetUsd: numberText(model.perUserBudgetUsd),
    enabled: copy ? true : model.enabled,
  };
}

/** Point the form at a source, picking a sensible model and agent for it. */
function withSource(f: FormState, source: HackathonSource, all: BotflowModelOption[]): FormState {
  const options = modelsFor(source, all);
  const first = source === 'platform' ? options.find((m) => m.keyConfigured) ?? null : options[0] ?? null;
  const next: FormState = {
    ...f,
    source,
    baseModelId: first?.id ?? '',
    customModel: planVendor(source) !== null && !first,
    harness: defaultHarness(source, first?.id ?? null),
  };
  return withSuggestions(next, first);
}

function withSuggestions(f: FormState, base: BotflowModelOption | null): FormState {
  return {
    ...f,
    label: f.labelAuto ? suggestedLabel(f, base) : f.label,
    glyph: f.glyphAuto ? suggestedGlyph(f, base) : f.glyph,
  };
}

function baseOf(f: FormState, all: BotflowModelOption[]): BotflowModelOption | null {
  if (f.source === 'endpoint' || f.customModel || !f.baseModelId) return null;
  return all.find((m) => m.id === f.baseModelId) ?? null;
}

function toInput(f: FormState, all: BotflowModelOption[]): HackathonModelInput {
  const source = f.source ?? 'platform';
  const base = baseOf(f, all);
  // Prices belong to entries without a Botflow model behind them.
  const priced = !base && source !== 'platform';
  return {
    label: f.label.trim(),
    glyph: f.glyph || null,
    description: f.description.trim() || null,
    enabled: f.enabled,
    harness: f.harness,
    source,
    baseModelId: base?.id ?? null,
    apiModelId: base ? base.apiModelId : source === 'platform' ? '' : f.apiModelId.trim(),
    effort: f.effort || null,
    endpointBaseUrl: source === 'endpoint' ? f.endpointBaseUrl.trim() : null,
    viaRelay: f.viaRelay,
    contextTokens: base ? null : numberOrNull(f.contextTokens),
    supportsImages: base ? base.supportsImages : f.supportsImages,
    priceInput: priced ? numberOrNull(f.priceInput) : null,
    priceCachedInput: priced ? numberOrNull(f.priceCachedInput) : null,
    priceOutput: priced ? numberOrNull(f.priceOutput) : null,
    budgetUsd: numberOrNull(f.budgetUsd),
    perUserBudgetUsd: numberOrNull(f.perUserBudgetUsd),
  };
}

const PATCH_KEYS = [
  'label',
  'glyph',
  'description',
  'harness',
  'source',
  'baseModelId',
  'apiModelId',
  'effort',
  'endpointBaseUrl',
  'viaRelay',
  'contextTokens',
  'supportsImages',
  'priceInput',
  'priceCachedInput',
  'priceOutput',
  'budgetUsd',
  'perUserBudgetUsd',
] as const satisfies readonly (keyof HackathonModelInput)[];

const served = (i: HackathonModelInput) => `${i.harness}|${i.source}|${i.apiModelId}|${(i.endpointBaseUrl ?? '').replace(/\/+$/, '')}`;

const price = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 3 })}`;

function Row({ error, className, children }: { error?: string; className?: string; children: ReactNode }) {
  return (
    <div data-invalid={error ? '' : undefined} className={className}>
      {children}
    </div>
  );
}

function Group({ title, description, children }: { title: string; description?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-4 border-t border-border pt-5">
      <div>
        <h3 className="text-sm font-semibold text-fg">{title}</h3>
        {description && <p className="mt-0.5 text-[13px] leading-relaxed text-muted">{description}</p>}
      </div>
      {children}
    </section>
  );
}

export function ModelDialog({
  mode,
  ...rest
}: {
  /** null = closed. */
  mode: ModelDialogMode | null;
  hackathonId: string;
  detail: AdminDetailResponse;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  if (!mode) return null;
  // Keyed by what was opened, so each opening starts from a fresh form while
  // the lineup keeps refreshing behind it.
  const key = `${mode.kind}:${mode.kind === 'new' ? mode.source ?? '' : mode.model.id}`;
  return <ModelForm key={key} mode={mode} {...rest} />;
}

function initialForm(mode: ModelDialogMode, all: BotflowModelOption[]): FormState {
  if (mode.kind !== 'new') return formFromModel(mode.model, all, mode.kind === 'duplicate');
  return mode.source ? withSource(emptyForm(), mode.source, all) : emptyForm();
}

function ModelForm({
  mode,
  hackathonId,
  detail,
  onClose,
  onSaved,
}: {
  mode: ModelDialogMode;
  hackathonId: string;
  detail: AdminDetailResponse;
  onClose: () => void;
  onSaved: () => Promise<void> | void;
}) {
  const { toast } = useToast();
  const uid = useId();
  const bodyRef = useRef<HTMLDivElement>(null);
  const all = detail.botflowModels ?? [];
  const [form, setForm] = useState<FormState>(() => initialForm(mode, all));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const editing = mode.kind === 'edit' ? mode.model : null;
  const copiedFrom = mode.kind === 'duplicate' ? mode.model : null;
  const source = form.source;
  const base = baseOf(form, all);
  const options = modelsFor(source, all);
  const agents = source ? harnessesFor(source, base?.id ?? null) : [];
  const relayReady = Boolean(detail.hackathon.relay?.url && detail.hackathon.relay?.hasSecret);
  const connections = detail.connections;

  const clearError = (...keys: string[]) =>
    setErrors((prev) => {
      if (!keys.some((k) => k in prev)) return prev;
      const next = { ...prev };
      for (const k of keys) delete next[k];
      return next;
    });

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    clearError(key);
  };

  const chooseSource = (next: HackathonSource) => {
    setForm((f) => (f.source === next ? f : withSource(f, next, all)));
    clearError('source', 'baseModelId', 'apiModelId', 'harness', 'endpointBaseUrl');
  };

  const chooseModel = (value: string) => {
    setForm((f) => {
      const custom = value === OTHER;
      const picked = custom ? null : all.find((m) => m.id === value) ?? null;
      const next: FormState = { ...f, customModel: custom, baseModelId: picked?.id ?? '' };
      const allowed = f.source ? harnessesFor(f.source, picked?.id ?? null) : [];
      if (f.source && !allowed.includes(next.harness)) next.harness = defaultHarness(f.source, picked?.id ?? null);
      return withSuggestions(next, picked);
    });
    clearError('baseModelId', 'apiModelId', 'harness');
  };

  const setApiModelId = (value: string) => {
    setForm((f) => withSuggestions({ ...f, apiModelId: value }, null));
    clearError('apiModelId');
  };

  const input = toInput(form, all);
  const before = editing ? toInput(formFromModel(editing, all, false), all) : null;
  const swap = before !== null && served(before) !== served(input);

  async function submit() {
    if (!source || saving) return;
    const found = validateHackathonModelInput(input);
    // One message is enough when no Botflow model is picked.
    if (source === 'platform' && found.baseModelId) delete found.apiModelId;
    if (Object.keys(found).length > 0) {
      setErrors(found);
      setSubmitError('Check the highlighted fields.');
      requestAnimationFrame(() => bodyRef.current?.querySelector('[data-invalid]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
      return;
    }
    setErrors({});
    setSubmitError(null);
    setSaving(true);
    try {
      const key = form.endpointApiKey.trim();
      if (editing && before) {
        const patch: Record<string, unknown> = {};
        for (const k of PATCH_KEYS) if (before[k] !== input[k]) patch[k] = input[k];
        if (source === 'endpoint') {
          if (key) patch.endpointApiKey = key;
          else if (form.removeKey && editing.hasEndpointKey) patch.endpointApiKey = null;
        }
        if (Object.keys(patch).length > 0) {
          await adminApi(`/${hackathonId}/models/${editing.id}`, { method: 'PATCH', body: patch });
          toast({ title: 'Model saved', description: swap ? 'Threads on it use the new setup from their next request.' : undefined });
        }
      } else {
        await adminApi(`/${hackathonId}/models`, {
          method: 'POST',
          body: { ...input, ...(source === 'endpoint' && key ? { endpointApiKey: key } : {}) },
        });
        toast({ title: 'Added to the lineup', description: input.enabled ? 'Contestants can pick it now.' : 'It is off until you switch it on.' });
      }
      await onSaved();
      onClose();
    } catch (err) {
      if (err instanceof ApiError && Object.keys(err.fields).length > 0) {
        setErrors(err.fields);
        requestAnimationFrame(() => bodyRef.current?.querySelector('[data-invalid]')?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
      }
      setSubmitError(errorText(err));
    } finally {
      setSaving(false);
    }
  }

  const title = editing ? `Edit ${editing.label}` : copiedFrom ? `Duplicate ${copiedFrom.label}` : 'Add a model';
  const endpointBase = form.endpointBaseUrl.trim().replace(/\/+$/, '');
  const showServerDetails = source === 'endpoint' || (planVendor(source) !== null && form.customModel);

  return (
    <Dialog
      open
      onClose={saving ? () => {} : onClose}
      title={title}
      description={
        editing
          ? 'Changes apply while the event runs. Contestants on this model follow from their next request.'
          : 'Choose who serves it, then how contestants see it.'
      }
      size="xl"
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void submit()} disabled={saving || !source}>
            {saving && <Spinner />}
            {editing ? 'Save changes' : 'Add to lineup'}
          </Button>
        </>
      }
    >
      <div ref={bodyRef} className="space-y-5">
        <Row error={errors.source}>
          <div role="radiogroup" aria-label="Where this model is served from" className="grid gap-2 sm:grid-cols-2">
            {SOURCE_CARDS.map((card) => {
              const active = source === card.source;
              const missing =
                (card.source === 'claude-plan' && !connections?.claude?.connected) ||
                (card.source === 'chatgpt-plan' && !connections?.chatgpt?.connected);
              const Icon = card.icon;
              return (
                <button
                  key={card.source}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => chooseSource(card.source)}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-3 text-left transition-colors',
                    active ? 'border-accent bg-accent-soft ring-2 ring-accent/20' : 'border-border bg-bg hover:border-border-strong hover:bg-elevated',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border',
                      active ? 'border-accent/30 bg-bg text-accent' : 'border-border bg-elevated text-muted',
                    )}
                  >
                    <Icon className="h-4 w-4" strokeWidth={1.75} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-sm font-medium text-fg">{card.title}</span>
                      {missing && <Badge tone="warning">Not connected</Badge>}
                    </span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-muted">{card.pays}</span>
                    {missing && (
                      <span className="mt-1 block text-xs leading-relaxed text-muted">
                        Connect it under Connections on this tab. Until then the model shows a problem.
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          {errors.source && <p className="mt-1.5 text-xs text-danger">{errors.source}</p>}
        </Row>

        {source && (
          <>
            <Group title="Model and agent">
              {source !== 'endpoint' && (
                <Row error={errors.baseModelId}>
                  <Field
                    label="Model"
                    htmlFor={`${uid}-model`}
                    error={errors.baseModelId}
                    hint={
                      base
                        ? `${PROVIDER_DISPLAY_NAME[base.provider] ?? base.provider} · ${base.apiModelId} · ${fmtTokens(base.contextTokens)} context · list price ${price(base.priceInput)} in / ${price(base.priceOutput)} out per million tokens`
                        : source === 'platform'
                          ? 'Served on Botflow’s own API key at list price.'
                          : undefined
                    }
                  >
                    <Select
                      id={`${uid}-model`}
                      value={form.customModel ? OTHER : form.baseModelId}
                      onChange={(e) => chooseModel(e.target.value)}
                      aria-invalid={errors.baseModelId ? true : undefined}
                    >
                      {!form.customModel && !form.baseModelId && <option value="">Pick a model…</option>}
                      {options.map((m) => {
                        const off = source === 'platform' && !m.keyConfigured;
                        return (
                          <option key={m.id} value={m.id} disabled={off}>
                            {source === 'platform' ? `${PROVIDER_DISPLAY_NAME[m.provider] ?? m.provider} · ` : ''}
                            {m.displayName} · {price(m.priceInput)} in / {price(m.priceOutput)} out
                            {off ? ' (no API key on this deployment)' : ''}
                          </option>
                        );
                      })}
                      {source !== 'platform' && <option value={OTHER}>Other model id…</option>}
                    </Select>
                  </Field>
                </Row>
              )}

              {source === 'endpoint' && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Row error={errors.endpointBaseUrl} className="sm:col-span-2">
                    <Field
                      label="Base URL"
                      htmlFor={`${uid}-url`}
                      error={errors.endpointBaseUrl}
                      hint="The address up to, but not including, the path the agent adds."
                    >
                      <TextInput
                        id={`${uid}-url`}
                        inputMode="url"
                        value={form.endpointBaseUrl}
                        onChange={(e) => set('endpointBaseUrl', e.target.value)}
                        placeholder="https://api.example.com/v1"
                        aria-invalid={errors.endpointBaseUrl ? true : undefined}
                        className="font-mono text-[13px]"
                      />
                    </Field>
                  </Row>
                  <Row>
                    <Field
                      label="API key"
                      htmlFor={`${uid}-key`}
                      hint={
                        editing?.hasEndpointKey
                          ? form.removeKey
                            ? 'The saved key is removed when you save.'
                            : 'A key is saved. Type a new one to replace it.'
                          : copiedFrom?.hasEndpointKey
                            ? 'The key isn’t copied. Enter it again.'
                            : 'Optional. Leave empty for a server that needs none.'
                      }
                    >
                      <div className="flex items-center gap-2">
                        <TextInput
                          id={`${uid}-key`}
                          type="password"
                          value={form.endpointApiKey}
                          onChange={(e) => setForm((f) => ({ ...f, endpointApiKey: e.target.value, removeKey: false }))}
                          placeholder={editing?.hasEndpointKey && !form.removeKey ? '●●●●●●●● (saved)' : 'sk-…'}
                          disabled={form.removeKey}
                          className="font-mono text-[13px]"
                        />
                        {editing?.hasEndpointKey && (
                          <Button
                            variant={form.removeKey ? 'outline' : 'danger-outline'}
                            size="sm"
                            onClick={() => setForm((f) => ({ ...f, removeKey: !f.removeKey, endpointApiKey: '' }))}
                          >
                            {form.removeKey ? 'Keep' : 'Remove'}
                          </Button>
                        )}
                      </div>
                    </Field>
                  </Row>
                </div>
              )}

              {showServerDetails && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Row error={errors.apiModelId}>
                    <Field
                      label="Model id"
                      htmlFor={`${uid}-apimodel`}
                      error={errors.apiModelId}
                      hint="Sent as the model in every request."
                    >
                      <TextInput
                        id={`${uid}-apimodel`}
                        value={form.apiModelId}
                        onChange={(e) => setApiModelId(e.target.value)}
                        placeholder={source === 'claude-plan' ? 'claude-…' : source === 'chatgpt-plan' ? 'gpt-…' : 'model-name'}
                        aria-invalid={errors.apiModelId ? true : undefined}
                        className="font-mono text-[13px]"
                      />
                    </Field>
                  </Row>
                  <Row error={errors.contextTokens}>
                    <Field
                      label="Context size, in tokens"
                      htmlFor={`${uid}-context`}
                      error={errors.contextTokens}
                      hint="Empty uses 128,000."
                    >
                      <TextInput
                        id={`${uid}-context`}
                        inputMode="numeric"
                        value={form.contextTokens}
                        onChange={(e) => set('contextTokens', e.target.value)}
                        placeholder="128000"
                        aria-invalid={errors.contextTokens ? true : undefined}
                        className="tabular-nums"
                      />
                    </Field>
                  </Row>
                  <SettingRow
                    className="sm:col-span-2"
                    title="Reads images"
                    description="Off: contestants can’t attach screenshots or pictures to this model."
                    control={<Switch checked={form.supportsImages} onChange={(v) => set('supportsImages', v)} aria-label="Reads images" />}
                  />
                  <div className="sm:col-span-2">
                    <div className="text-[13px] font-medium text-fg">List price, in dollars per million tokens</div>
                    <div className="mt-1.5 grid gap-3 sm:grid-cols-3">
                      {(
                        [
                          ['priceInput', 'Input'],
                          ['priceCachedInput', 'Cached input'],
                          ['priceOutput', 'Output'],
                        ] as const
                      ).map(([key, label]) => (
                        <Row key={key} error={errors[key]}>
                          <Field label={<span className="font-normal text-muted">{label}</span>} htmlFor={`${uid}-${key}`} error={errors[key]}>
                            <MoneyInput
                              id={`${uid}-${key}`}
                              value={form[key]}
                              onChange={(v) => set(key, v)}
                              placeholder="None"
                              invalid={Boolean(errors[key])}
                            />
                          </Field>
                        </Row>
                      ))}
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted">
                      Optional. With no prices its usage counts as free, and budgets never stop it.
                    </p>
                  </div>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                <Row error={errors.harness}>
                  <Field
                    label="Agent"
                    error={errors.harness}
                    hint={
                      source === 'endpoint' ? (
                        <>
                          {AGENT_LABEL[form.harness]} will call{' '}
                          <code className="break-all rounded bg-soft px-1 font-mono text-[11px] text-fg">
                            {(endpointBase || '<base URL>') + AGENT_PATH[form.harness]}
                          </code>
                          . The server must speak {HARNESS_PROTOCOL[form.harness]}.
                        </>
                      ) : source === 'claude-plan' ? (
                        'A Claude plan only answers Claude Code.'
                      ) : source === 'chatgpt-plan' ? (
                        'A ChatGPT plan only answers Codex.'
                      ) : agents.length > 1 ? (
                        `The agent that runs each turn. ${AGENT_LABEL[agents.find((a) => a !== 'opencode') ?? 'opencode']} is the vendor’s own; OpenCode works with every model.`
                      ) : (
                        'Botflow runs this vendor’s models through OpenCode.'
                      )
                    }
                  >
                    {agents.length > 1 ? (
                      <Tabs
                        stretch
                        options={agents.map((a) => ({ value: a, text: AGENT_LABEL[a] }))}
                        selected={form.harness}
                        onSelect={(a) => set('harness', a)}
                      />
                    ) : (
                      <div className="flex h-9 items-center rounded-lg border border-border bg-elevated px-3 text-sm text-fg pointer-coarse:h-11">
                        {AGENT_LABEL[agents[0] ?? form.harness]}
                      </div>
                    )}
                  </Field>
                </Row>
                <Row error={errors.effort}>
                  <Field
                    label="Effort"
                    htmlFor={`${uid}-effort`}
                    error={errors.effort}
                    hint="How hard the model thinks before answering. Default leaves it to the model."
                  >
                    <Select id={`${uid}-effort`} value={form.effort} onChange={(e) => set('effort', e.target.value as EffortLevel | '')}>
                      <option value="">Default</option>
                      {EFFORT_LEVELS.map((level) => (
                        <option key={level} value={level}>
                          {EFFORT_LABEL[level] ?? level}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </Row>
              </div>
            </Group>

            <Group title="What contestants see" description="Nothing here says who serves the model.">
              <div className="grid gap-4 sm:grid-cols-2">
                <Row error={errors.label}>
                  <Field label="Name" htmlFor={`${uid}-label`} error={errors.label}>
                    <TextInput
                      id={`${uid}-label`}
                      value={form.label}
                      maxLength={60}
                      onChange={(e) => {
                        setForm((f) => ({ ...f, label: e.target.value, labelAuto: false }));
                        clearError('label');
                      }}
                      placeholder="Free: GPT 6.2 Sol"
                      aria-invalid={errors.label ? true : undefined}
                    />
                  </Field>
                </Row>
                <Row error={errors.description}>
                  <Field
                    label="Description"
                    htmlFor={`${uid}-description`}
                    error={errors.description}
                    hint={`Optional. ${form.description.length} of 200.`}
                  >
                    <TextArea
                      id={`${uid}-description`}
                      value={form.description}
                      maxLength={200}
                      rows={2}
                      onChange={(e) => set('description', e.target.value)}
                      placeholder="Fast and free. Good for most of the build."
                      aria-invalid={errors.description ? true : undefined}
                      className="min-h-9"
                    />
                  </Field>
                </Row>
              </div>
              <Row error={errors.glyph}>
                <div className="mb-1.5 text-[13px] font-medium text-fg">Glyph</div>
                <GlyphPicker
                  value={form.glyph}
                  onChange={(g) => {
                    setForm((f) => ({ ...f, glyph: g, glyphAuto: false }));
                    clearError('glyph');
                  }}
                  error={errors.glyph}
                />
              </Row>
            </Group>

            <Group title="Limits and routing">
              <div className="grid gap-4 sm:grid-cols-2">
                <Row error={errors.budgetUsd}>
                  <Field
                    label="Budget for everyone together"
                    htmlFor={`${uid}-budget`}
                    error={errors.budgetUsd}
                    hint="When this much is used, the model stops for everyone."
                  >
                    <MoneyInput id={`${uid}-budget`} value={form.budgetUsd} onChange={(v) => set('budgetUsd', v)} invalid={Boolean(errors.budgetUsd)} />
                  </Field>
                </Row>
                <Row error={errors.perUserBudgetUsd}>
                  <Field
                    label="Budget per contestant"
                    htmlFor={`${uid}-userbudget`}
                    error={errors.perUserBudgetUsd}
                    hint="Each contestant’s share of this model."
                  >
                    <MoneyInput
                      id={`${uid}-userbudget`}
                      value={form.perUserBudgetUsd}
                      onChange={(v) => set('perUserBudgetUsd', v)}
                      invalid={Boolean(errors.perUserBudgetUsd)}
                    />
                  </Field>
                </Row>
              </div>
              <p className="text-xs leading-relaxed text-muted">
                Budgets count usage at list price, whether a plan covered it or not. Empty means no cap.
              </p>
              <SettingRow
                title="Route through my computer"
                description={
                  relayReady
                    ? 'Requests for this model leave from your computer instead of Botflow’s servers.'
                    : 'Set up the relay under “Route models through your computer” on this tab first.'
                }
                control={
                  <Switch
                    checked={form.viaRelay}
                    onChange={(v) => set('viaRelay', v)}
                    // Without a relay it can only be switched off.
                    disabled={!relayReady && !form.viaRelay}
                    aria-label="Route through my computer"
                  />
                }
              />
              {!editing && (
                <SettingRow
                  title="On as soon as it is added"
                  description="Off: it stays out of the picker until you switch it on in the lineup."
                  control={<Switch checked={form.enabled} onChange={(v) => set('enabled', v)} aria-label="On as soon as it is added" />}
                />
              )}
            </Group>

            {swap && (
              <Notice tone="info">
                This changes what answers behind {editing?.label ?? 'this model'}. Threads already on it use the new setup from their next
                request.
              </Notice>
            )}
          </>
        )}

        {submitError && (
          <Notice tone="danger" role="alert">
            {submitError}
          </Notice>
        )}
      </div>
    </Dialog>
  );
}
