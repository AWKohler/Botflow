'use client';

/**
 * /hackathon-admin: every hackathon, and the dialog that makes a new one.
 */
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { ChevronRight, Plus, Trophy } from 'lucide-react';
import { BrandMark } from '@/components/site/SiteHeader';
import { UserButton } from '@/components/auth';
import { Badge, Notice } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/ui/card';
import { Dialog } from '@/components/ui/dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { Field, Select, TextInput } from '@/components/ui/field';
import { cn } from '@/lib/utils';
import type { AdminHackathonSummary } from '@/lib/hackathon/admin-types';
import { STATUS_LABEL, formatCountdown, formatJoinCode, hackathonClock, type HackathonStatus } from '@/lib/hackathon/shared';
import { adminApi, useAdminPoll } from './data';
import { STATUS_TONE } from './dashboard';
import { BoardLoading, Spinner, errorMessage, fmtDate, fmtLength, useServerClock } from './parts';

interface ListResponse {
  serverNow: number;
  hackathons: AdminHackathonSummary[];
}

/** Hackathons that are going on come first, then the rest, newest first. */
const STATUS_RANK: Record<HackathonStatus, number> = {
  live: 0,
  paused: 0,
  open: 1,
  ended: 2,
  judging: 2,
  draft: 3,
  complete: 4,
};

export function HackathonList() {
  // "?" is the collection itself: the poll hook treats an empty path as "nothing to fetch".
  const list = useAdminPoll<ListResponse>('?', 20_000);
  const now = useServerClock(list.data?.serverNow ?? 0);
  const [creating, setCreating] = useState(false);

  const hackathons = [...(list.data?.hackathons ?? [])].sort(
    (a, b) =>
      STATUS_RANK[hackathonClock(a, now).status] - STATUS_RANK[hackathonClock(b, now).status] || b.createdAt - a.createdAt,
  );

  return (
    <>
      <header className="sticky top-0 z-20 border-b border-border bg-bg/85 backdrop-blur-lg">
        <div className="mx-auto flex h-14 max-w-7xl items-center gap-x-4 px-6 sm:px-10">
          <Link href="/projects" aria-label="Back to Botflow" className="flex shrink-0 items-center gap-2.5 rounded-md">
            <BrandMark />
            <Badge className="max-[359px]:hidden">Admin</Badge>
          </Link>
          <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-fg">Hackathons</span>
          <UserButton afterSignOutUrl="/" />
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-6 pb-24 pt-8 sm:px-10">
        <PageHeader
          className="mb-8"
          title="All hackathons"
          description="Run a timed build event: set the model lineup, start the clock, watch every contestant live, then judge and present."
          action={
            <Button onClick={() => setCreating(true)}>
              <Plus aria-hidden className="h-4 w-4" strokeWidth={2} />
              New hackathon
            </Button>
          }
        />

        {!list.data ? (
          list.loading ? (
            <BoardLoading what="hackathons" />
          ) : (
            <EmptyState
              tone="danger"
              icon={Trophy}
              title="The hackathons couldn't be loaded"
              description={list.error ?? 'Try again in a moment.'}
              action={
                <Button variant="outline" onClick={() => void list.refresh()}>
                  Try again
                </Button>
              }
            />
          )
        ) : hackathons.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border-strong">
            <EmptyState
              icon={Trophy}
              title="No hackathons yet"
              description="A hackathon is a timed event where contestants join with a code and build apps against the clock, using a model lineup you control. You run the clock and watch everyone live, then judge the submissions and present the winners."
              action={
                <Button onClick={() => setCreating(true)}>
                  <Plus aria-hidden className="h-4 w-4" strokeWidth={2} />
                  New hackathon
                </Button>
              }
            />
          </div>
        ) : (
          <ul className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
            {hackathons.map((h) => (
              <li key={h.id}>
                <HackathonCard hackathon={h} now={now} />
              </li>
            ))}
          </ul>
        )}
      </main>

      <NewHackathonDialog open={creating} onClose={() => setCreating(false)} />
    </>
  );
}

function HackathonCard({ hackathon: h, now }: { hackathon: AdminHackathonSummary; now: number }) {
  const clock = hackathonClock(h, now);
  const status = clock.status;
  const counting = status === 'live' || status === 'paused';
  return (
    <Link
      href={`/hackathon-admin/${h.id}`}
      className="group flex h-full flex-col rounded-xl border border-border bg-surface p-4 transition-[border-color,box-shadow] hover:border-border-strong hover:shadow-sm sm:p-5"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="truncate text-[15px] font-semibold leading-6 text-fg">{h.name}</h2>
          <p className="mt-0.5 line-clamp-2 min-h-5 text-[13px] leading-relaxed text-muted">{h.tagline || 'No tagline'}</p>
        </div>
        <Badge tone={STATUS_TONE[status]} className="mt-0.5 shrink-0">
          {STATUS_LABEL[status]}
        </Badge>
      </div>

      <div className="mt-4 flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <div>
          <div className="text-[11px] text-muted">Join code</div>
          <div className="font-mono text-lg font-semibold tracking-[0.12em] text-fg">{formatJoinCode(h.joinCode ?? '')}</div>
        </div>
        {counting && (
          <div>
            <div className="text-[11px] text-muted">{status === 'paused' ? 'Paused with' : 'Time left'}</div>
            <div className="font-mono text-lg font-semibold tabular-nums text-fg">{formatCountdown(clock.remainingMs)}</div>
          </div>
        )}
      </div>

      <dl className="mt-4 grid grid-cols-3 gap-2 border-t border-border pt-3 text-center">
        <Count label="Contestants" value={h.participantCount} />
        <Count label="Projects" value={h.projectCount} />
        <Count label="Submissions" value={h.submissionCount} />
      </dl>

      <div className="mt-3 flex items-center justify-between gap-3 text-xs text-muted">
        <span>
          {fmtLength(h.durationMinutes)} to build · created {fmtDate(h.createdAt)}
        </span>
        <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5 group-hover:text-fg" strokeWidth={1.75} />
      </div>
    </Link>
  );
}

function Count({ label, value }: { label: string; value: number | null | undefined }) {
  return (
    <div className="flex flex-col-reverse">
      <dt className="text-[11px] text-muted">{label}</dt>
      <dd className="text-base font-semibold tabular-nums text-fg">{(value ?? 0).toLocaleString('en-US')}</dd>
    </div>
  );
}

/* ------------------------------ new hackathon ------------------------------ */

const PRESETS = [60, 120, 180, 240, 480, 1440];
const MIN_MINUTES = 5;
const MAX_MINUTES = 7 * 24 * 60;

function NewHackathonDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const router = useRouter();
  const formId = useId();
  const [name, setName] = useState('');
  const [tagline, setTagline] = useState('');
  const [length, setLength] = useState<number | 'custom'>(180);
  const [customValue, setCustomValue] = useState('');
  const [customUnit, setCustomUnit] = useState<'minutes' | 'hours'>('minutes');
  const [errors, setErrors] = useState<{ name?: string; length?: string }>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setTagline('');
    setLength(180);
    setCustomValue('');
    setCustomUnit('minutes');
    setErrors({});
    setSubmitError(null);
    setSaving(false);
  }, [open]);

  const customMinutes = customValue.trim() === '' ? Number.NaN : Math.round(Number(customValue) * (customUnit === 'hours' ? 60 : 1));
  const minutes = length === 'custom' ? customMinutes : length;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const next: typeof errors = {};
    if (!name.trim()) next.name = 'Give the hackathon a name.';
    if (!Number.isFinite(minutes) || minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
      next.length = 'Enter a length between 5 minutes and 7 days.';
    }
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setSaving(true);
    setSubmitError(null);
    try {
      const created = await adminApi<{ ok: true; id: string }>('', {
        method: 'POST',
        body: { name: name.trim(), ...(tagline.trim() ? { tagline: tagline.trim() } : {}), durationMinutes: minutes },
      });
      router.push(`/hackathon-admin/${created.id}`);
    } catch (err) {
      console.error('[hackathon-admin] create failed:', errorMessage(err));
      setSubmitError(errorMessage(err));
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={saving ? () => {} : onClose}
      title="New hackathon"
      description="It starts as a draft that contestants can't see. You can change everything here until the clock starts."
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={saving}>
            {saving && <Spinner />}
            Create hackathon
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit} className="space-y-5" noValidate>
        <Field label="Name" htmlFor={`${formId}-name`} error={errors.name}>
          <TextInput
            id={`${formId}-name`}
            data-autofocus
            value={name}
            maxLength={80}
            placeholder="Winter build night"
            aria-invalid={errors.name ? true : undefined}
            onChange={(e) => {
              setName(e.target.value);
              if (errors.name) setErrors((cur) => ({ ...cur, name: undefined }));
            }}
          />
        </Field>

        <Field label="Tagline" htmlFor={`${formId}-tagline`} hint="Optional. One line contestants see under the name.">
          <TextInput
            id={`${formId}-tagline`}
            value={tagline}
            maxLength={160}
            placeholder="Three hours, one idea, ship it"
            onChange={(e) => setTagline(e.target.value)}
          />
        </Field>

        <Field label="Length of the build window" error={errors.length} hint="The clock counts down from this once you start it.">
          <div role="radiogroup" aria-label="Length of the build window" className="flex flex-wrap gap-1.5">
            {PRESETS.map((preset) => (
              <LengthChip
                key={preset}
                selected={length === preset}
                onSelect={() => {
                  setLength(preset);
                  setErrors((cur) => ({ ...cur, length: undefined }));
                }}
              >
                {fmtLength(preset)}
              </LengthChip>
            ))}
            <LengthChip selected={length === 'custom'} onSelect={() => setLength('custom')}>
              Custom
            </LengthChip>
          </div>
          {length === 'custom' && (
            <div className="flex items-center gap-2 pt-1">
              <TextInput
                type="number"
                inputMode="decimal"
                min={0}
                step="any"
                aria-label="Custom length"
                className="w-28"
                value={customValue}
                placeholder={customUnit === 'hours' ? '1.5' : '90'}
                aria-invalid={errors.length ? true : undefined}
                onChange={(e) => {
                  setCustomValue(e.target.value);
                  if (errors.length) setErrors((cur) => ({ ...cur, length: undefined }));
                }}
              />
              <div className="w-32">
                <Select aria-label="Unit" value={customUnit} onChange={(e) => setCustomUnit(e.target.value === 'hours' ? 'hours' : 'minutes')}>
                  <option value="minutes">minutes</option>
                  <option value="hours">hours</option>
                </Select>
              </div>
              {Number.isFinite(customMinutes) && customMinutes >= MIN_MINUTES && customMinutes <= MAX_MINUTES && (
                <span className="text-xs tabular-nums text-muted">= {fmtLength(customMinutes)}</span>
              )}
            </div>
          )}
        </Field>

        {submitError && (
          <Notice tone="danger" role="alert">
            {submitError}
          </Notice>
        )}
      </form>
    </Dialog>
  );
}

function LengthChip({ selected, onSelect, children }: { selected: boolean; onSelect: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cn(
        'h-8 min-w-12 rounded-lg border px-3 text-[13px] font-medium tabular-nums transition-colors pointer-coarse:h-10 pointer-coarse:px-3.5 pointer-coarse:text-sm',
        selected
          ? 'border-accent bg-accent-soft text-accent'
          : 'border-border bg-transparent text-fg hover:border-border-strong hover:bg-elevated',
      )}
    >
      {children}
    </button>
  );
}
