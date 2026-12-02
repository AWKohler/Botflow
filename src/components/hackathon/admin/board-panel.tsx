'use client';
/* eslint-disable @next/next/no-img-element */

/**
 * One contestant up close: their app running (the admin can use it here),
 * the conversation with the agent, what they have used, and the controls
 * that apply to them alone. Polled every few seconds while it is open.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ExternalLink, MonitorOff, Play, RotateCw } from 'lucide-react';
import { Badge, Notice } from '@/components/ui/badge';
import { Button, buttonClass } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { Field, Select, TextInput } from '@/components/ui/field';
import { Tabs } from '@/components/ui/tabs';
import { tableFrameClass, tableHeadCellClass, tableHeadRowClass } from '@/components/ui/table';
import { cn } from '@/lib/utils';
import type { AdminParticipant, AdminParticipantDetail, AdminProject, AdminTranscriptMessage } from '@/lib/hackathon/admin-types';
import { useNow } from '@/components/hackathon/use-hackathon';
import { adminApi, fmtAgo, fmtMicros, fmtTokens, useAdminPoll } from './data';
import {
  Avatar,
  BudgetBar,
  ConfirmDialog,
  Spinner,
  dollarsText,
  errorMessage,
  fmtDate,
  fmtTime,
  parseDollars,
  usageOf,
  useRun,
} from './parts';
import { PREVIEW_SANDBOX, currentProject, presenceOf, projectsOf } from './board-model';

type Pane = 'conversation' | 'usage' | 'manage';

export function ParticipantPanel({
  hackathonId,
  snapshot,
  defaultBudgetUsd,
  now,
  onClose,
  refresh,
}: {
  hackathonId: string;
  /** The contestant as the board last saw them: shown at once, while the closer look loads. */
  snapshot: AdminParticipant;
  /** The hackathon's per-contestant budget, used when they have none of their own. */
  defaultBudgetUsd: number | null;
  now: number;
  onClose: () => void;
  refresh: () => Promise<void>;
}) {
  const participantId = snapshot.id;
  // Pinned to one project from the start, so the preview doesn't change under the admin.
  const [projectId, setProjectId] = useState<string | null>(() => currentProject(snapshot)?.id ?? null);
  const [pane, setPane] = useState<Pane>('conversation');

  const poll = useAdminPoll<AdminParticipantDetail>(
    `/${hackathonId}/participants/${participantId}${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`,
    4_000,
  );
  // The hook keeps its last answer while the next one loads; ignore one about somebody else.
  const data = poll.data?.participant?.id === participantId ? poll.data : null;
  const participant = data?.participant ?? snapshot;
  const projects = projectsOf(participant);
  const project = projects.find((x) => x.id === (projectId ?? data?.project?.id)) ?? data?.project ?? null;
  // The conversation in hand belongs to the project the server answered for.
  const inStep = Boolean(data && (data.project?.id ?? null) === (project?.id ?? null));

  const pollRefresh = poll.refresh;
  const refreshAll = async () => {
    await Promise.all([refresh(), pollRefresh()]);
  };

  const presence = presenceOf(participant, now);
  const removed = participant.status === 'removed';

  return (
    <Dialog
      open
      onClose={onClose}
      size="xl"
      className="max-w-[1500px] lg:h-[calc(100dvh-2rem)]"
      title={
        <span className="flex min-w-0 items-center gap-2.5">
          <Avatar name={participant.name ?? ''} imageUrl={participant.imageUrl} size={28} />
          <span className="truncate">{participant.name || 'Contestant'}</span>
          {removed ? <Badge tone="danger">Removed</Badge> : participant.submission ? <Badge tone="accent">Submitted</Badge> : null}
        </span>
      }
      description={
        <>
          {presence.label}
          {participant.email ? ` · ${participant.email}` : ''}. Contestants are not notified when you look.
        </>
      }
    >
      <div className="flex flex-col gap-5 lg:h-full lg:min-h-[480px] lg:flex-row">
        <section aria-label="Preview" className="flex min-w-0 flex-col gap-3 lg:flex-1">
          <PreviewPane
            key={project?.id ?? 'none'}
            hackathonId={hackathonId}
            project={project}
            projects={projects}
            onSelectProject={setProjectId}
            submittedProjectId={participant.submission?.projectId ?? null}
            now={now}
            refresh={refreshAll}
          />
        </section>

        <section aria-label="Details" className="flex min-w-0 flex-col gap-3 lg:min-h-0 lg:w-[400px] lg:shrink-0">
          <Tabs<Pane>
            stretch
            selected={pane}
            onSelect={setPane}
            options={[
              { value: 'conversation', text: 'Conversation' },
              { value: 'usage', text: 'Usage' },
              { value: 'manage', text: 'Manage' },
            ]}
          />
          {pane === 'conversation' && (
            <Conversation
              key={project?.id ?? 'none'}
              who={participant.name || 'Contestant'}
              project={project}
              threads={inStep ? (data?.threads ?? []) : null}
              transcript={inStep ? (data?.transcript ?? []) : null}
              error={!data ? poll.error : null}
              now={now}
            />
          )}
          {pane === 'usage' && (
            <div className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
              <UsagePane participant={participant} usageByModel={data?.usageByModel ?? null} defaultBudgetUsd={defaultBudgetUsd} />
            </div>
          )}
          {pane === 'manage' && (
            <div className="lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
              <ManagePane
                key={participantId}
                hackathonId={hackathonId}
                participant={participant}
                defaultBudgetUsd={defaultBudgetUsd}
                refresh={refreshAll}
              />
            </div>
          )}
        </section>
      </div>
    </Dialog>
  );
}

/* --------------------------------- preview --------------------------------- */

function PreviewPane({
  hackathonId,
  project,
  projects,
  onSelectProject,
  submittedProjectId,
  now,
  refresh,
}: {
  hackathonId: string;
  project: AdminProject | null;
  projects: AdminProject[];
  onSelectProject: (id: string) => void;
  submittedProjectId: string | null;
  now: number;
  refresh: () => Promise<void>;
}) {
  const [reloads, setReloads] = useState(0);
  // The address the start request answered with, until the board reports the server as up.
  const [startedUrl, setStartedUrl] = useState<string | null>(null);
  const [starting, setStarting] = useState<number | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [thumbFailed, setThumbFailed] = useState(false);
  const tick = useNow(1_000, starting != null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const running = Boolean(project?.devServer?.running && project.devServer.previewUrl);
  useEffect(() => {
    if (running) setStartedUrl(null);
  }, [running]);
  const previewUrl = running ? (project?.devServer.previewUrl ?? null) : startedUrl;

  const start = async () => {
    if (!project || starting != null) return;
    setStarting(Date.now());
    setStartError(null);
    try {
      const res = await adminApi<{ ok: true; previewUrl: string }>(`/${hackathonId}/projects/${project.id}`, { method: 'POST' });
      if (!alive.current) return;
      if (res.previewUrl) setStartedUrl(res.previewUrl);
      void refresh();
    } catch (err) {
      // Only the server's sentence: the address of a contestant's dev server is never logged.
      console.error('[hackathon-admin] starting a dev server failed:', errorMessage(err));
      if (alive.current) setStartError(errorMessage(err));
    } finally {
      if (alive.current) setStarting(null);
    }
  };
  const elapsed = starting != null ? Math.max(0, Math.floor((tick - starting) / 1000)) : 0;

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {projects.length > 1 ? (
          <div className="min-w-0 flex-1 basis-48">
            <Select aria-label="Project" value={project?.id ?? ''} onChange={(e) => onSelectProject(e.target.value)}>
              {projects.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                  {x.id === submittedProjectId ? ' (submitted)' : ''}
                  {x.agent ? ' · agent working' : x.devServer?.running ? ' · dev server up' : ''}
                </option>
              ))}
            </Select>
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <div className="truncate text-sm font-semibold text-fg">{project?.name ?? 'No project yet'}</div>
          </div>
        )}
        {project && (
          <span className="flex flex-wrap items-center gap-1.5">
            {running && (
              <Badge tone="success">
                <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-success-solid" />
                Live
              </Badge>
            )}
            {project.agent && <Badge tone="info">Agent working</Badge>}
            {project.id === submittedProjectId && <Badge tone="accent">Submitted</Badge>}
          </span>
        )}
        {previewUrl && (
          <span className="flex items-center gap-1.5">
            <Button variant="outline" size="sm" onClick={() => setReloads((n) => n + 1)}>
              <RotateCw aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />
              Reload
            </Button>
            <a
              href={previewUrl}
              target="_blank"
              rel="noreferrer noopener"
              referrerPolicy="no-referrer"
              className={buttonClass({ variant: 'outline', size: 'sm' })}
            >
              <ExternalLink aria-hidden className="h-3.5 w-3.5" strokeWidth={1.75} />
              Open in new tab
            </a>
          </span>
        )}
      </div>

      <div className="relative aspect-[4/3] min-h-[260px] overflow-hidden rounded-lg border border-border bg-elevated lg:aspect-auto lg:min-h-0 lg:flex-1">
        {previewUrl ? (
          <iframe
            key={reloads}
            src={previewUrl}
            title={`${project?.name ?? 'Project'}, running`}
            sandbox={PREVIEW_SANDBOX}
            referrerPolicy="no-referrer"
            className="absolute inset-0 h-full w-full border-0"
          />
        ) : !project ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-muted">
            <MonitorOff aria-hidden className="h-6 w-6" strokeWidth={1.5} />
            <p className="text-sm">They haven&apos;t started a project yet.</p>
          </div>
        ) : (
          <>
            {project.thumbnailUrl && !thumbFailed && (
              <img
                src={project.thumbnailUrl}
                alt={`Last screenshot of ${project.name}`}
                onError={() => setThumbFailed(true)}
                className="absolute inset-0 h-full w-full object-contain object-top opacity-60"
              />
            )}
            <div className="absolute inset-0 flex items-center justify-center p-4">
              <div className="w-full max-w-sm rounded-xl border border-border bg-bg p-4 text-center shadow-lg">
                <p className="text-sm font-medium text-fg">The dev server isn&apos;t running</p>
                <p className="mt-1 text-[13px] leading-relaxed text-muted">
                  {project.thumbnailUrl && !thumbFailed
                    ? `Behind this is the last screenshot${project.lastActiveAt ? `, from ${fmtAgo(project.lastActiveAt, now)}` : ''}.`
                    : 'There is no screenshot of this project yet.'}{' '}
                  Starting it wakes their sandbox.
                </p>
                <Button className="mt-3" disabled={starting != null} onClick={() => void start()}>
                  {starting != null ? <Spinner /> : <Play aria-hidden className="h-4 w-4" strokeWidth={2} />}
                  {starting != null ? 'Starting…' : 'Start the dev server'}
                </Button>
                {starting != null && (
                  <p className="mt-2 text-xs tabular-nums text-muted" role="status">
                    {elapsed}s so far. This can take a minute.
                  </p>
                )}
                {startError && (
                  <Notice tone="danger" role="alert" className="mt-3 text-left">
                    {startError}
                  </Notice>
                )}
              </div>
            </div>
          </>
        )}
      </div>

      {previewUrl && <p className="text-xs leading-relaxed text-muted">This is their running app. What you do in it happens in their app.</p>}
    </>
  );
}

/* ------------------------------- conversation ------------------------------ */

const LONG_MESSAGE = 900;

function Message({ message, who }: { message: AdminTranscriptMessage; who: string }) {
  const [expanded, setExpanded] = useState(false);
  const text = message.text ?? '';
  const long = text.length > LONG_MESSAGE;
  const user = message.role === 'user';
  // The same tool many times in a row reads as one chip with a count.
  const tools: { name: string; count: number }[] = [];
  for (const name of message.tools ?? []) {
    const last = tools[tools.length - 1];
    if (last && last.name === name) last.count += 1;
    else tools.push({ name, count: 1 });
  }
  return (
    <li className={cn('rounded-lg border px-3 py-2', user ? 'border-accent/20 bg-accent-soft' : 'border-border bg-surface')}>
      <div className="flex items-baseline justify-between gap-3 text-[11px]">
        <span className={cn('font-medium', user ? 'text-accent' : 'text-muted')}>{user ? who : 'Agent'}</span>
        <time className="tabular-nums text-subtle">{fmtTime(message.at)}</time>
      </div>
      {text && (
        <p className="mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-fg">
          {long && !expanded ? `${text.slice(0, LONG_MESSAGE).trimEnd()}…` : text}
        </p>
      )}
      {long && (
        <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-1 text-xs font-medium text-accent hover:underline">
          {expanded ? 'Show less' : 'Show all'}
        </button>
      )}
      {tools.length > 0 && (
        <ul aria-label="Tools used" className="mt-1.5 flex flex-wrap gap-1">
          {tools.map((tool, i) => (
            <li
              key={`${tool.name}-${i}`}
              className="rounded-md border border-border bg-elevated px-1.5 py-px font-mono text-[11px] leading-4 text-muted"
            >
              {tool.name}
              {tool.count > 1 && <span className="text-subtle"> ×{tool.count}</span>}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function Conversation({
  who,
  project,
  threads,
  transcript,
  error,
  now,
}: {
  who: string;
  project: AdminProject | null;
  /** Null while the closer look is loading. */
  threads: AdminParticipantDetail['threads'] | null;
  transcript: AdminTranscriptMessage[] | null;
  error: string | null;
  now: number;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Follow the newest message until the admin scrolls up to read; then leave the view alone.
  const following = useRef(true);
  const [behind, setBehind] = useState(false);
  const last = transcript?.[transcript.length - 1];
  const signature = transcript ? `${transcript.length}:${last?.id ?? ''}:${last?.text?.length ?? 0}:${last?.tools?.length ?? 0}` : '';

  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !signature) return;
    if (following.current) el.scrollTop = el.scrollHeight;
    else setBehind(true);
  }, [signature]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    following.current = atEnd;
    if (atEnd) setBehind(false);
  };
  const jump = () => {
    const el = box.current;
    if (!el) return;
    following.current = true;
    setBehind(false);
    el.scrollTop = el.scrollHeight;
  };

  const shown = threads ? [...threads].sort((a, b) => Number(b.running) - Number(a.running) || b.updatedAt - a.updatedAt) : [];
  // The server sends the conversation of the thread that is running, else the newest.
  const readingId = shown[0]?.id ?? null;

  return (
    <div className="flex min-h-0 flex-col gap-2.5 lg:flex-1">
      {shown.length > 0 && (
        <ul aria-label="Threads" className="flex max-h-[4.75rem] flex-wrap gap-1.5 overflow-y-auto">
          {shown.map((thread) => (
            <li
              key={thread.id}
              title={`Last activity ${fmtAgo(thread.updatedAt, now)}`}
              className={cn(
                'inline-flex max-w-full items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs',
                thread.id === readingId ? 'border-border-strong bg-elevated text-fg' : 'border-border text-muted',
              )}
            >
              {thread.running && <span aria-hidden className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-accent motion-reduce:animate-none" />}
              <span className="truncate">{thread.title || 'Untitled thread'}</span>
              {thread.running && <span className="shrink-0 text-accent">running</span>}
              {thread.id === readingId && <span className="shrink-0 text-subtle">shown below</span>}
            </li>
          ))}
        </ul>
      )}

      <div className="relative min-h-0 lg:flex-1">
        <div
          ref={box}
          onScroll={onScroll}
          tabIndex={0}
          role="log"
          aria-label={`Conversation between ${who} and the agent, read only`}
          className="h-[26rem] overflow-y-auto overscroll-contain rounded-lg border border-border bg-bg p-2.5 outline-none focus-visible:border-accent lg:absolute lg:inset-0 lg:h-auto"
        >
          {transcript == null ? (
            <p className="flex h-full items-center justify-center gap-2 text-[13px] text-muted" role={error ? 'alert' : 'status'}>
              {error ? (
                error
              ) : (
                <>
                  <Spinner /> Loading the conversation…
                </>
              )}
            </p>
          ) : transcript.length === 0 ? (
            <p className="flex h-full items-center justify-center px-6 text-center text-[13px] leading-relaxed text-muted">
              {project ? 'Nothing has been said in this project yet.' : 'The conversation shows here once they start a project.'}
            </p>
          ) : (
            <ol className="space-y-2">
              {transcript.map((message) => (
                <Message key={message.id} message={message} who={who} />
              ))}
            </ol>
          )}
        </div>
        {behind && (
          <Button variant="secondary" size="xs" onClick={jump} className="absolute bottom-3 left-1/2 -translate-x-1/2 shadow-md">
            <ArrowDown aria-hidden className="h-3.5 w-3.5" strokeWidth={2} />
            Newest messages
          </Button>
        )}
      </div>
      <p className="text-xs text-muted">Read only. The last 60 messages of the thread shown.</p>
    </div>
  );
}

/* ---------------------------------- usage ---------------------------------- */

function UsagePane({
  participant,
  usageByModel,
  defaultBudgetUsd,
}: {
  participant: AdminParticipant;
  usageByModel: AdminParticipantDetail['usageByModel'] | null;
  defaultBudgetUsd: number | null;
}) {
  const usage = usageOf(participant.usage);
  const budgetUsd = participant.budgetUsd ?? defaultBudgetUsd;
  const rows = [...(usageByModel ?? [])].sort((a, b) => usageOf(b.usage).costMicros - usageOf(a.usage).costMicros);
  const figures: [string, string][] = [
    ['Billed', fmtMicros(usage.billedMicros)],
    ['Covered by plan', fmtMicros(usage.planMicros)],
    ['Requests', usage.requests.toLocaleString('en-US')],
    ['Tokens in', fmtTokens(usage.tokensIn)],
    ['Tokens out', fmtTokens(usage.tokensOut)],
    ['Cached', fmtTokens(usage.cachedTokensRead + usage.cachedTokensWrite)],
  ];
  return (
    <div className="space-y-4">
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
        {figures.map(([label, value]) => (
          <div key={label} className="rounded-lg border border-border bg-surface px-3 py-2">
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="mt-0.5 text-base font-semibold tabular-nums text-fg">{value}</dd>
          </div>
        ))}
      </dl>

      {budgetUsd != null && (
        <div className="rounded-lg border border-border bg-surface px-3 py-2.5">
          <div className="mb-1.5 text-xs text-muted">
            {participant.budgetUsd != null ? 'Their own budget' : 'Budget (the hackathon default)'}, real money only
          </div>
          <BudgetBar usedMicros={usage.billedMicros} budgetUsd={budgetUsd} label="Budget used" />
        </div>
      )}

      <div>
        <h3 className="mb-2 text-[13px] font-semibold text-fg">By model</h3>
        {usageByModel == null ? (
          <p className="flex items-center gap-2 text-[13px] text-muted" role="status">
            <Spinner /> Loading…
          </p>
        ) : rows.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-[13px] text-muted">No model usage yet.</p>
        ) : (
          <div className={tableFrameClass}>
            <table className="w-full text-[13px]">
              <thead>
                <tr className={tableHeadRowClass}>
                  <th scope="col" className={tableHeadCellClass}>Model</th>
                  <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>Requests</th>
                  <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>Tokens</th>
                  <th scope="col" className={cn(tableHeadCellClass, 'text-right')}>List price</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((row) => {
                  const u = usageOf(row.usage);
                  return (
                    <tr key={row.id}>
                      <th scope="row" className="px-3 py-2 text-left font-medium text-fg">
                        <span className="block max-w-[10rem] truncate">{row.label || 'Unknown model'}</span>
                        <span className="block text-[11px] font-normal text-muted">{row.funding === 'plan' ? 'Covered by plan' : 'Billed'}</span>
                      </th>
                      <td className="px-3 py-2 text-right tabular-nums text-muted">{u.requests.toLocaleString('en-US')}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-muted">{fmtTokens(u.tokensIn + u.tokensOut)}</td>
                      <td className="px-3 py-2 text-right tabular-nums text-fg">{fmtMicros(u.costMicros)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------- manage --------------------------------- */

function ManagePane({
  hackathonId,
  participant,
  defaultBudgetUsd,
  refresh,
}: {
  hackathonId: string;
  participant: AdminParticipant;
  defaultBudgetUsd: number | null;
  refresh: () => Promise<void>;
}) {
  const { busy, error, run } = useRun(refresh);
  const [name, setName] = useState(participant.name ?? '');
  const [budget, setBudget] = useState(dollarsText(participant.budgetUsd));
  const [saved, setSaved] = useState<'name' | 'budget' | null>(null);
  const [confirming, setConfirming] = useState(false);
  const removed = participant.status === 'removed';
  const who = participant.name || 'this contestant';

  const patch = (key: string, body: Record<string, unknown>) =>
    run(key, () => adminApi(`/${hackathonId}/participants/${participant.id}`, { method: 'PATCH', body }));

  const trimmedName = name.trim();
  const nameChanged = trimmedName !== (participant.name ?? '');
  const budgetValue = parseDollars(budget);
  const budgetInvalid = Number.isNaN(budgetValue);
  const budgetChanged = !budgetInvalid && budgetValue !== (participant.budgetUsd ?? null);

  const saveName = async (e: FormEvent) => {
    e.preventDefault();
    if (!trimmedName || !nameChanged || busy) return;
    setSaved(null);
    if (await patch('name', { displayName: trimmedName })) setSaved('name');
  };
  const saveBudget = async (e: FormEvent) => {
    e.preventDefault();
    if (budgetInvalid || !budgetChanged || busy) return;
    setSaved(null);
    if (await patch('budget', { budgetUsd: budgetValue })) setSaved('budget');
  };

  return (
    <div className="space-y-5">
      <form onSubmit={saveName}>
        <Field
          label="Name on the board and the stage"
          htmlFor="hk-p-name"
          error={!trimmedName ? 'A contestant needs a name.' : undefined}
          hint={saved === 'name' ? 'Saved.' : 'Changes what you and the audience see, not their account.'}
        >
          <div className="flex gap-2">
            <TextInput
              id="hk-p-name"
              value={name}
              maxLength={60}
              onChange={(e) => {
                setName(e.target.value);
                setSaved(null);
              }}
            />
            <Button type="submit" variant="outline" disabled={!trimmedName || !nameChanged || busy !== null}>
              {busy === 'name' && <Spinner />}
              Rename
            </Button>
          </div>
        </Field>
      </form>

      <form onSubmit={saveBudget}>
        <Field
          label="Personal budget"
          htmlFor="hk-p-budget"
          error={budgetInvalid ? 'Enter a dollar amount, or leave it empty.' : undefined}
          hint={
            saved === 'budget'
              ? 'Saved.'
              : `Real money only. Empty uses the hackathon default (${
                  defaultBudgetUsd != null ? `${fmtMicros(defaultBudgetUsd * 1_000_000)} each` : 'no cap'
                }).`
          }
        >
          <div className="flex gap-2">
            <div className="relative flex-1">
              <span aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-muted">
                $
              </span>
              <TextInput
                id="hk-p-budget"
                inputMode="decimal"
                value={budget}
                placeholder={defaultBudgetUsd != null ? String(defaultBudgetUsd) : 'No cap'}
                className="pl-6 tabular-nums"
                aria-invalid={budgetInvalid ? true : undefined}
                onChange={(e) => {
                  setBudget(e.target.value);
                  setSaved(null);
                }}
              />
            </div>
            <Button type="submit" variant="outline" disabled={budgetInvalid || !budgetChanged || busy !== null}>
              {busy === 'budget' && <Spinner />}
              Set
            </Button>
          </div>
        </Field>
      </form>

      {error && (
        <Notice tone="danger" role="alert">
          {error}
        </Notice>
      )}

      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 border-t border-border pt-4 text-[13px]">
        <dt className="text-muted">Email</dt>
        <dd className="truncate text-fg">{participant.email || 'Unknown'}</dd>
        <dt className="text-muted">Joined</dt>
        <dd className="text-fg">
          {fmtDate(participant.joinedAt)} at {fmtTime(participant.joinedAt)}
        </dd>
        <dt className="text-muted">Projects</dt>
        <dd className="tabular-nums text-fg">{projectsOf(participant).length}</dd>
        {participant.submission?.note && (
          <>
            <dt className="text-muted">Submission note</dt>
            <dd className="whitespace-pre-wrap break-words text-fg">{participant.submission.note}</dd>
          </>
        )}
      </dl>

      <div className="rounded-lg border border-border px-3 py-3">
        <div className="text-sm font-medium text-fg">{removed ? 'Removed from the hackathon' : 'Remove from the hackathon'}</div>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">
          {removed
            ? "They can't use the hackathon's models and can't rejoin with the code."
            : "They lose the hackathon's models right away and can't rejoin with the code."}
        </p>
        <Button
          variant={removed ? 'outline' : 'danger-outline'}
          size="sm"
          className="mt-2.5"
          disabled={busy !== null}
          onClick={() => setConfirming(true)}
        >
          {busy === 'status' && <Spinner />}
          {removed ? 'Let back in' : 'Remove from hackathon'}
        </Button>
      </div>

      <ConfirmDialog
        open={confirming}
        onClose={() => setConfirming(false)}
        zIndex={220}
        title={removed ? `Let ${who} back in?` : `Remove ${who}?`}
        confirmLabel={removed ? 'Let back in' : 'Remove'}
        danger={!removed}
        busy={busy === 'status'}
        onConfirm={async () => {
          await patch('status', { status: removed ? 'active' : 'removed' });
          setConfirming(false);
        }}
      >
        {removed ? (
          <p>They get the hackathon&apos;s models back and count as a contestant again.</p>
        ) : (
          <>
            <p>
              A removed contestant loses the hackathon&apos;s models right away, and the join code won&apos;t let them back in.
            </p>
            <p>Their projects are kept. You can let them back in from the Removed list on the board.</p>
          </>
        )}
      </ConfirmDialog>
    </div>
  );
}
