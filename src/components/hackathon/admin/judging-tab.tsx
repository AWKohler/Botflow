'use client';

/**
 * The Judging tab: where things stand, the criteria, every submission with
 * the current judge's scores, who hasn't submitted, and the awards.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ArrowDownWideNarrow, Eye, Inbox, MonitorPlay, TriangleAlert } from 'lucide-react';
import type { AdminJudgingResponse, AdminSubmission } from '@/lib/hackathon/admin-types';
import { STATUS_LABEL, effectiveStatus, type HackathonStatus } from '@/lib/hackathon/shared';
import { Badge, Notice, type BadgeTone } from '@/components/ui/badge';
import { Button, buttonClass } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Select, TextInput } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { StatTile } from '@/components/panel/ui';
import type { AdminTabProps } from './dashboard';
import { adminApi, fmtAgo, useAdminJudging } from './data';
import { AwardsEditor } from './judging-awards';
import { CriteriaEditor } from './judging-criteria';
import { SubmissionPreview } from './judging-preview';
import { ScoreInput } from './judging-score-input';
import { Avatar, ConfirmDialog, Panel, Spinner, errorText } from './lineup-parts';

type Criterion = AdminJudgingResponse['criteria'][number];
type ControlAction = 'judging' | 'reopen_submissions' | 'complete' | 'reopen';

const DEFAULT_JUDGE = 'Judge';
const ADD_JUDGE = '__add';
const judgeKey = (hackathonId: string) => `botflow:hackathon:${hackathonId}:judge`;
const cellKey = (participantId: string, criterionId: string, judge: string) => `${participantId}|${criterionId}|${judge}`;

const STANDING: Record<HackathonStatus, string> = {
  draft: 'Still being set up. Submissions arrive after the clock stops.',
  open: 'The lobby is open. Submissions arrive after the clock stops.',
  live: 'The clock is running. Contestants pick a project to submit when time is up.',
  paused: 'The clock is paused. Contestants pick a project to submit when time is up.',
  ended: 'Time is up and contestants are choosing what to submit. Start judging to lock the submissions.',
  judging: 'Submissions are locked. Score them, pick the winners, then announce results.',
  complete: 'Results are announced. Contestants see the awards you have revealed.',
};

// Kept here instead of imported from the dashboard, which imports this tab.
const STATUS_TONE: Record<HackathonStatus, BadgeTone> = {
  draft: 'neutral',
  open: 'info',
  live: 'success',
  paused: 'warning',
  ended: 'warning',
  judging: 'accent',
  complete: 'neutral',
};

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * A submission's total the way the server works it out (per criterion: the
 * judges' average, times the weight), with scores still being saved counted in.
 */
function totalOf(sub: AdminSubmission, criteria: Criterion[], pending: Record<string, number | null>, judge: string): number {
  return round2(
    criteria.reduce((sum, c) => {
      const byJudge: Record<string, number> = { ...(sub.scores?.[c.id] ?? {}) };
      const key = cellKey(sub.participantId, c.id, judge);
      if (key in pending) {
        const value = pending[key];
        if (value == null) delete byJudge[judge];
        else byJudge[judge] = Math.min(c.max, value);
      }
      const given = Object.values(byJudge).filter((v) => Number.isFinite(v));
      return given.length === 0 ? sum : sum + (given.reduce((a, b) => a + b, 0) / given.length) * c.weight;
    }, 0),
  );
}

export function JudgingTab(props: AdminTabProps) {
  const judging = useAdminJudging(props.hackathonId);
  if (!judging.data) {
    return judging.loading ? (
      <div className="flex items-center justify-center gap-2 py-24 text-sm text-muted">
        <Spinner className="h-4 w-4" /> Loading submissions…
      </div>
    ) : (
      <EmptyState
        tone="danger"
        icon={TriangleAlert}
        title="Judging couldn’t be loaded"
        description={judging.error ?? 'Try again in a moment.'}
        action={
          <Button variant="outline" onClick={() => void judging.refresh()}>
            Try again
          </Button>
        }
      />
    );
  }
  return <JudgingBody {...props} data={judging.data} refreshJudging={judging.refresh} />;
}

function JudgingBody({
  hackathonId,
  live,
  refresh,
  data,
  refreshJudging,
}: AdminTabProps & { data: AdminJudgingResponse; refreshJudging: () => Promise<void> }) {
  const { toast } = useToast();
  const hackathon = live?.hackathon ?? data.hackathon;
  const status = effectiveStatus(hackathon);
  const criteria = useMemo(() => data.criteria ?? [], [data.criteria]);
  const submissions = useMemo(() => data.submissions ?? [], [data.submissions]);
  const missing = data.missing ?? [];
  const contestants = submissions.length + missing.length;

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshJudging(), refresh()]);
  }, [refreshJudging, refresh]);

  /* ---------------------------------- judges --------------------------------- */

  const [judge, setJudge] = useState(DEFAULT_JUDGE);
  const [extraJudges, setExtraJudges] = useState<string[]>([]);
  const [addingJudge, setAddingJudge] = useState(false);
  const [newJudge, setNewJudge] = useState('');
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(judgeKey(hackathonId))?.trim();
      if (stored) setJudge(stored.slice(0, 40));
    } catch {
      // No storage (private mode): the default judge is used.
    }
  }, [hackathonId]);
  const chooseJudge = (name: string) => {
    setJudge(name);
    try {
      window.localStorage.setItem(judgeKey(hackathonId), name);
    } catch {
      // Not remembered; nothing else depends on it.
    }
  };
  const judges = useMemo(
    () => [...new Set([...(data.judges ?? []), ...extraJudges, judge])].sort((a, b) => a.localeCompare(b)),
    [data.judges, extraJudges, judge],
  );
  const addJudge = (e: FormEvent) => {
    e.preventDefault();
    const name = newJudge.trim().slice(0, 40);
    if (!name) return;
    setExtraJudges((prev) => (prev.includes(name) ? prev : [...prev, name]));
    chooseJudge(name);
    setNewJudge('');
    setAddingJudge(false);
  };

  /* ---------------------------------- scores --------------------------------- */

  const [pending, setPending] = useState<Record<string, number | null>>({});
  const saveScore = useCallback(
    async (participantId: string, criterionId: string, score: number | null) => {
      const key = cellKey(participantId, criterionId, judge);
      setPending((prev) => ({ ...prev, [key]: score }));
      try {
        await adminApi(`/${hackathonId}/judging`, { method: 'PUT', body: { scores: [{ participantId, criterionId, judge, score }] } });
        await refreshJudging();
      } finally {
        setPending((prev) => {
          const rest = { ...prev };
          delete rest[key];
          return rest;
        });
      }
    },
    [hackathonId, judge, refreshJudging],
  );

  // Scoring changes the ranking; rows stay where they are while the admin
  // works down the list, and re-sort when asked.
  const [frozen, setFrozen] = useState<string[] | null>(null);
  const displayed = useMemo(() => {
    if (!frozen) return submissions;
    const byId = new Map(submissions.map((s) => [s.participantId, s]));
    const kept = frozen.map((id) => byId.get(id)).filter((s): s is AdminSubmission => Boolean(s));
    return [...kept, ...submissions.filter((s) => !frozen.includes(s.participantId))];
  }, [frozen, submissions]);
  const rankOf = useMemo(() => new Map(submissions.map((s, i) => [s.participantId, i + 1])), [submissions]);
  const outOfOrder = displayed.some((s, i) => submissions[i]?.participantId !== s.participantId);
  const freeze = () => setFrozen((prev) => prev ?? displayed.map((s) => s.participantId));

  const scoredByJudge = submissions.filter((s) => criteria.length > 0 && criteria.every((c) => s.scores?.[c.id]?.[judge] != null)).length;

  const scoreFields = (sub: AdminSubmission) => (
    <div className="flex flex-wrap gap-x-3 gap-y-3">
      {criteria.map((c) => (
        <ScoreInput
          key={cellKey(sub.participantId, c.id, judge)}
          label={c.label}
          max={c.max}
          value={sub.scores?.[c.id]?.[judge]}
          others={Object.entries(sub.scores?.[c.id] ?? {})
            .filter(([name]) => name !== judge)
            .map(([name, score]) => ({ judge: name, score }))}
          onSave={(score) => saveScore(sub.participantId, c.id, score)}
          onFocus={freeze}
        />
      ))}
    </div>
  );

  /* ---------------------------------- preview -------------------------------- */

  const [viewingId, setViewingId] = useState<string | null>(null);
  const viewingIndex = viewingId ? displayed.findIndex((s) => s.participantId === viewingId) : -1;
  const viewing = viewingIndex >= 0 ? displayed[viewingIndex] : null;

  /* ---------------------------------- control -------------------------------- */

  const [busy, setBusy] = useState<ControlAction | null>(null);
  const [announcing, setAnnouncing] = useState(false);
  const [announceError, setAnnounceError] = useState<string | null>(null);
  const control = async (action: ControlAction): Promise<boolean> => {
    setBusy(action);
    try {
      await adminApi(`/${hackathonId}/control`, { body: { action } });
      await refreshAll();
      return true;
    } catch (err) {
      if (action === 'complete') setAnnounceError(errorText(err));
      else toast({ title: 'That didn’t work', description: errorText(err) });
      return false;
    } finally {
      setBusy(null);
    }
  };
  const awards = hackathon.awards ?? [];
  const withWinner = awards.filter((a) => a.participantId).length;
  const revealed = awards.filter((a) => a.revealedAt).length;

  const maxTotal = submissions[0]?.maxTotal ?? round2(criteria.reduce((sum, c) => sum + c.max * c.weight, 0));

  return (
    <div className="space-y-6">
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
          <div className="min-w-0 flex-1 basis-72">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold text-fg">
                <span className="tabular-nums">
                  {submissions.length} of {contestants}
                </span>{' '}
                {contestants === 1 ? 'contestant' : 'contestants'} submitted
              </h2>
              <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
            </div>
            <p className="mt-1 max-w-prose text-[13px] leading-relaxed text-muted">{STANDING[status]}</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {status === 'ended' && (
              <Button onClick={() => void control('judging')} disabled={busy !== null}>
                {busy === 'judging' && <Spinner />}
                Start judging
              </Button>
            )}
            {(status === 'judging' || status === 'ended') && (
              <Button
                variant={status === 'judging' ? 'default' : 'outline'}
                onClick={() => {
                  setAnnounceError(null);
                  setAnnouncing(true);
                }}
                disabled={busy !== null}
              >
                Announce results
              </Button>
            )}
            {status === 'judging' && (
              <Button variant="outline" onClick={() => void control('reopen_submissions')} disabled={busy !== null}>
                {busy === 'reopen_submissions' && <Spinner />}
                Reopen submissions
              </Button>
            )}
            {status === 'complete' && (
              <Button variant="outline" onClick={() => void control('reopen')} disabled={busy !== null}>
                {busy === 'reopen' && <Spinner />}
                Back to judging
              </Button>
            )}
            <a href={`/hackathon-admin/${hackathonId}/stage`} target="_blank" rel="noreferrer" className={buttonClass({ variant: 'outline' })}>
              <MonitorPlay className="h-4 w-4" strokeWidth={1.75} />
              Open stage
            </a>
          </div>
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <StatTile label="Submitted" value={`${submissions.length} / ${contestants}`} sub={missing.length > 0 ? `${missing.length} still to submit` : 'Everyone is in'} />
          <StatTile
            label={`Scored as ${judge}`}
            value={`${scoredByJudge} / ${submissions.length}`}
            sub={criteria.length === 1 ? '1 criterion each' : `${criteria.length} criteria each`}
          />
          <StatTile label="Top total" value={submissions.length > 0 ? `${submissions[0].total}` : '–'} sub={`of ${maxTotal} possible`} />
          <StatTile
            label="Awards"
            value={`${withWinner} / ${awards.length}`}
            sub={awards.length === 0 ? 'None yet' : `have a winner · ${revealed} revealed`}
          />
        </div>
      </Card>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <div className="min-w-0 space-y-6">
          <Panel
            title="Submissions"
            description={
              judges.length > 1
                ? 'Best first. Scores save as you type. A total averages the judges on each criterion, then applies the weights.'
                : 'Best first. Scores save as you type; an empty field means no score yet.'
            }
            action={
              addingJudge ? (
                <form onSubmit={addJudge} className="flex items-center gap-2">
                  <TextInput
                    value={newJudge}
                    onChange={(e) => setNewJudge(e.target.value)}
                    maxLength={40}
                    placeholder="Judge’s name"
                    aria-label="New judge’s name"
                    autoFocus
                    className="w-40"
                  />
                  <Button type="submit" size="sm" disabled={!newJudge.trim()}>
                    Add
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setAddingJudge(false)}>
                    Cancel
                  </Button>
                </form>
              ) : (
                <label className="flex items-center gap-2 text-[13px] text-muted">
                  <span className="whitespace-nowrap">Scoring as</span>
                  <span className="block w-40">
                    <Select
                      value={judge}
                      onChange={(e) => {
                        if (e.target.value === ADD_JUDGE) setAddingJudge(true);
                        else chooseJudge(e.target.value);
                      }}
                    >
                      {judges.map((name) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                      <option value={ADD_JUDGE}>Add judge…</option>
                    </Select>
                  </span>
                </label>
              )
            }
          >
            {submissions.length === 0 ? (
              <EmptyState
                icon={Inbox}
                title="No submissions yet"
                description={
                  status === 'judging' || status === 'complete'
                    ? 'Nobody submitted a project. Reopen submissions to let contestants enter one.'
                    : 'Contestants choose one project to submit once time is up. They appear here as they do.'
                }
                className="py-10"
              />
            ) : (
              <>
                {outOfOrder && (
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-elevated px-3 py-2 text-[13px] text-muted">
                    <span>New scores changed the ranking. Rows stay put while you score.</span>
                    <Button variant="outline" size="xs" onClick={() => setFrozen(null)}>
                      <ArrowDownWideNarrow className="h-3.5 w-3.5" strokeWidth={1.75} />
                      Sort by score
                    </Button>
                  </div>
                )}
                <ul className="divide-y divide-border rounded-xl border border-border bg-bg">
                  {displayed.map((sub) => {
                    const rank = rankOf.get(sub.participantId) ?? 0;
                    const total = totalOf(sub, criteria, pending, judge);
                    return (
                      <li key={sub.participantId} className="p-3.5 sm:p-4">
                        <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
                          <div className="flex min-w-0 flex-1 basis-64 items-start gap-3">
                            <span
                              className="mt-0.5 w-7 shrink-0 text-right text-sm font-semibold tabular-nums text-muted"
                              aria-label={`Rank ${rank}`}
                            >
                              {rank}
                            </span>
                            <Avatar name={sub.name} imageUrl={sub.imageUrl} size={32} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-baseline gap-x-2">
                                <span className="break-words text-sm font-semibold text-fg">{sub.name}</span>
                                <span className="break-words text-[13px] text-muted">{sub.project?.name ?? 'Untitled project'}</span>
                              </div>
                              {sub.note && <p className="mt-1 line-clamp-3 break-words text-[13px] leading-relaxed text-fg/80">“{sub.note}”</p>}
                              <p className="mt-1 text-xs text-muted">
                                {sub.submittedAt ? `Submitted ${fmtAgo(sub.submittedAt, data.serverNow || Date.now())}` : 'Submitted'}
                                {sub.project?.devServer?.running ? ' · running now' : ''}
                              </p>
                            </div>
                          </div>
                          <div className="flex flex-wrap items-start gap-x-4 gap-y-3 max-sm:pl-10">
                            {scoreFields(sub)}
                            <div className="flex items-center gap-3">
                              <div className="w-20 text-right">
                                <div className="text-[11px] font-medium text-muted">Total</div>
                                <div className="mt-1 flex h-9 items-center justify-end text-base font-semibold tabular-nums text-fg pointer-coarse:h-11">
                                  {total}
                                  <span className="ml-1 text-xs font-normal text-muted">/ {sub.maxTotal ?? maxTotal}</span>
                                </div>
                              </div>
                              <Button variant="outline" size="sm" className="mt-5" onClick={() => setViewingId(sub.participantId)}>
                                <Eye className="h-3.5 w-3.5" strokeWidth={1.75} />
                                View
                              </Button>
                            </div>
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </Panel>

          <Panel
            title="Not submitted"
            description={
              missing.length === 0
                ? 'Every contestant has submitted a project.'
                : status === 'judging' || status === 'complete'
                  ? 'Submissions are locked. Reopening them lets these contestants enter a project.'
                  : 'They can still pick a project to submit until you start judging.'
            }
            action={
              status === 'judging' && missing.length > 0 ? (
                <Button variant="outline" size="sm" onClick={() => void control('reopen_submissions')} disabled={busy !== null}>
                  {busy === 'reopen_submissions' && <Spinner />}
                  Reopen submissions
                </Button>
              ) : undefined
            }
          >
            {missing.length > 0 ? (
              <ul className="flex flex-wrap gap-2">
                {missing.map((m) => (
                  <li key={m.participantId} className="flex items-center gap-2 rounded-full border border-border bg-bg py-1 pl-1 pr-3 text-[13px]">
                    <Avatar name={m.name} imageUrl={null} size={22} />
                    <span className="text-fg">{m.name}</span>
                    <span className="tabular-nums text-muted">
                      {m.projectCount === 0 ? 'no projects' : m.projectCount === 1 ? '1 project' : `${m.projectCount} projects`}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </Panel>
        </div>

        <div className="min-w-0 space-y-6">
          <CriteriaEditor hackathonId={hackathonId} criteria={criteria} onSaved={refreshAll} />
          <AwardsEditor hackathonId={hackathonId} awards={awards} submissions={submissions} status={status} onChanged={refreshAll} />
        </div>
      </div>

      <SubmissionPreview
        hackathonId={hackathonId}
        submission={viewing}
        position={viewing ? `${viewingIndex + 1} of ${displayed.length}` : null}
        onPrev={viewingIndex > 0 ? () => setViewingId(displayed[viewingIndex - 1].participantId) : null}
        onNext={viewingIndex >= 0 && viewingIndex < displayed.length - 1 ? () => setViewingId(displayed[viewingIndex + 1].participantId) : null}
        onClose={() => setViewingId(null)}
        onStarted={() => void refreshJudging()}
        scoring={
          viewing ? (
            <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
              <div className="min-w-0">
                <div className="mb-2 text-xs text-muted">
                  Scoring as <span className="font-medium text-fg">{judge}</span>
                </div>
                {scoreFields(viewing)}
              </div>
              <div className="text-right">
                <div className="text-xs text-muted">Total</div>
                <div className="mt-1 text-xl font-semibold tabular-nums text-fg">
                  {totalOf(viewing, criteria, pending, judge)}
                  <span className="ml-1 text-sm font-normal text-muted">/ {viewing.maxTotal ?? maxTotal}</span>
                </div>
              </div>
            </div>
          ) : null
        }
      />

      <ConfirmDialog
        open={announcing}
        title="Announce results?"
        description="The hackathon moves to “Results in”. Contestants see the winners of the awards you have revealed on their Hackathon page. You can go back to judging afterwards."
        confirmLabel="Announce results"
        variant="default"
        busy={busy === 'complete'}
        error={announceError}
        onConfirm={() => {
          void control('complete').then((ok) => {
            if (ok) setAnnouncing(false);
          });
        }}
        onClose={() => setAnnouncing(false)}
      >
        <Notice tone={withWinner === awards.length && awards.length > 0 ? 'neutral' : 'warning'}>
          {awards.length === 0
            ? 'There are no awards yet, so there is nothing for contestants to see.'
            : `${withWinner} of ${awards.length} ${awards.length === 1 ? 'award has' : 'awards have'} a winner; ${revealed} ${revealed === 1 ? 'is' : 'are'} revealed to contestants. The rest stay hidden until you reveal them.`}
        </Notice>
      </ConfirmDialog>
    </div>
  );
}
