'use client';

import Link from 'next/link';
import { useEffect, useId, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import { ArrowUpRight, Check, Megaphone, Trophy, TriangleAlert, Users } from 'lucide-react';
import { AppShell } from '@/components/site/AppShell';
import { Badge, Notice } from '@/components/ui/badge';
import { Button, buttonClass } from '@/components/ui/button';
import { Card, SectionHeader } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { Field, TextInput } from '@/components/ui/field';
import { useToast } from '@/components/ui/toast';
import { serif } from '@/components/landing/fonts';
import { Markdown } from '@/components/ui/markdown';
import { cn } from '@/lib/utils';
import {
  JOIN_CODE_LENGTH,
  STATUS_LABEL,
  formatCountdown,
  formatJoinCode,
  normalizeJoinCode,
  type HackathonClock,
  type HackathonModelPublic,
  type HackathonProjectPublic,
  type HackathonPublic,
  type HackathonResultPublic,
  type HackathonStateResponse,
} from '@/lib/hackathon/shared';
import { HackathonGlyph } from '../glyph';
import { useHackathon, useHackathonClock, type UseHackathon } from '../use-hackathon';
import { HackathonComposer } from './hackathon-composer';
import { HackathonSubmitDialog } from './hackathon-submit-dialog';
import {
  ProjectThumb,
  STATUS_TONE,
  URGENCY_BAR,
  announcementTime,
  clockUrgency,
  formatWindow,
  markAnnouncementSeen,
  timeAgo,
  timeOfDay,
  useClockAnnouncement,
  useSubmitPrompt,
} from './shared';

/** How long the first answer may take before the page offers to try again. */
const SLOW_MS = 8_000;

/**
 * The contestants' page: enter with a code, then the clock, the brief, the
 * model lineup, their projects and the submission, and at the end the results.
 */
export function HackathonHome() {
  const hackathon = useHackathon();
  const clock = useHackathonClock(hackathon);
  const { state, loaded } = hackathon;

  // A failed request leaves the state as it was, so "not loaded" can last.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (loaded) return;
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [loaded]);

  return (
    <AppShell>
      {!loaded ? (
        slow ? (
          <EmptyState
            icon={TriangleAlert}
            title="The hackathon didn’t load"
            description="Botflow isn’t answering right now. Your projects are not affected."
            action={
              <Button variant="secondary" onClick={() => void hackathon.refresh()}>
                Try again
              </Button>
            }
          />
        ) : (
          <HomeSkeleton />
        )
      ) : state.hackathon && clock ? (
        <EventView hackathon={hackathon} event={state.hackathon} clock={clock} />
      ) : (
        <JoinCard running={state.active} refresh={hackathon.refresh} />
      )}
    </AppShell>
  );
}

function HomeSkeleton() {
  return (
    <div role="status" aria-label="Loading the hackathon" className="motion-safe:animate-pulse">
      <div className="h-5 w-24 rounded-full bg-elevated" />
      <div className="mt-3 h-7 w-64 max-w-full rounded bg-elevated" />
      <div className="mt-2.5 h-4 w-80 max-w-full rounded bg-elevated" />
      <div className="mt-8 grid gap-8 lg:grid-cols-[minmax(0,1fr)_19rem]">
        <div className="space-y-6">
          <div className="h-44 rounded-xl border border-border bg-surface" />
          <div className="h-32 rounded-xl border border-border bg-surface" />
        </div>
        <div className="h-56 rounded-xl border border-border bg-surface max-lg:hidden" />
      </div>
    </div>
  );
}

/* ---------------------------------- join ---------------------------------- */

function JoinCard({ running, refresh }: { running: boolean; refresh: () => Promise<void> }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [joined, setJoined] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const codeId = useId();
  const nameId = useId();
  const errorId = useId();

  // Joined, but the state on screen is still from before (an answer that was
  // already on its way, or one that failed): keep asking. This card goes
  // away, and the asking with it, once the hackathon arrives.
  useEffect(() => {
    if (!joined) return;
    const timer = setInterval(() => void refresh(), 1_500);
    return () => clearInterval(timer);
  }, [joined, refresh]);

  const complete = code.length === JOIN_CODE_LENGTH;
  // The dash appears as soon as there is something after it, so deleting
  // back across it never gets stuck.
  const shown = complete ? formatJoinCode(code) : code.length > 3 ? `${code.slice(0, 3)}-${code.slice(3)}` : code;

  const join = async (e: FormEvent) => {
    e.preventDefault();
    if (!complete || busy || joined) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/hackathon/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, displayName: name.trim() || undefined }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || (res.status === 429 ? 'Too many tries. Wait a minute, then try again.' : "Couldn't join the hackathon. Try again."));
        return;
      }
      // The page turns into the hackathon as soon as the new state arrives.
      setJoined(true);
      await refresh();
    } catch (err) {
      console.error('Joining the hackathon failed:', err);
      setError("Couldn't reach Botflow. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-md pt-4 sm:pt-10">
      <Card className="p-6 shadow-xs sm:p-8">
        <div className="mb-5 flex h-11 w-11 items-center justify-center rounded-xl border border-border bg-elevated text-accent">
          <Trophy aria-hidden="true" className="h-5 w-5" strokeWidth={1.75} />
        </div>
        <h1 className="text-xl font-semibold tracking-tight text-fg">Enter a hackathon</h1>
        <p className="mt-1.5 text-sm leading-relaxed text-muted">
          Type the six-character code the organizer is showing.
        </p>

        {!running && (
          <Notice className="mt-5">
            No hackathon is running right now. If the organizer gave you a code, enter it: the lobby may be about to open.
          </Notice>
        )}

        <form onSubmit={join} className="mt-6 space-y-5" noValidate>
          <Field label="Code" htmlFor={codeId}>
            <TextInput
              id={codeId}
              autoFocus
              value={shown}
              onChange={(e) => {
                setCode(normalizeJoinCode(e.target.value).slice(0, JOIN_CODE_LENGTH));
                setError(null);
              }}
              placeholder="ABC-DEF"
              inputMode="text"
              autoCapitalize="characters"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              disabled={busy || joined}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errorId : undefined}
              // The 16px floor for touch fields (globals.css) would shrink the code; it is larger than that anyway.
              className="h-14 pl-[calc(0.75rem+0.25em)] text-center font-mono text-2xl! font-semibold uppercase tracking-[0.25em] pointer-coarse:h-14 placeholder:font-normal"
            />
          </Field>

          <Field
            label="Name to show"
            htmlFor={nameId}
            hint="Optional. The organizer and the results use it. Leave it empty to use your account name."
          >
            <TextInput
              id={nameId}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={60}
              disabled={busy || joined}
              enterKeyHint="go"
            />
          </Field>

          {error && (
            <Notice id={errorId} tone="danger" role="alert">
              {error}
            </Notice>
          )}

          <Button type="submit" size="lg" className="w-full" disabled={!complete || busy || joined}>
            {busy || joined ? 'Entering…' : 'Enter hackathon'}
          </Button>
        </form>
      </Card>
    </div>
  );
}

/* -------------------------------- the event -------------------------------- */

/** What /start sends back to this page when it couldn't start a project. */
const START_ERRORS: Record<string, { title: string; description: string }> = {
  hackathon_not_live: { title: 'The clock isn’t running', description: 'Projects can be started for the hackathon only while its clock runs.' },
  hackathon_platform: { title: 'Not in this hackathon', description: 'The organizer has limited which kinds of project can be started. Pick another tab.' },
  hackathon_database_unavailable: { title: 'No database available', description: 'The hackathon’s database account isn’t connected. Start without a backend, or ask the organizer.' },
  hackathon_backend_required: { title: 'A backend is required', description: 'Every project in this hackathon needs a backend. Choose one under the prompt.' },
  hackathon_workspace: { title: 'Start it from here', description: 'Hackathon projects belong to you, not to a workspace.' },
  convex_not_connected: { title: 'Convex not connected', description: 'Connect your Convex account, or choose another backend.' },
  convex_provision_failed: { title: 'The database couldn’t be created', description: 'Convex didn’t create the project’s database. Try again.' },
  convex_quota: { title: 'Convex project limit reached', description: 'That Convex account has no room for another project.' },
  convex_limit_reached: { title: 'Managed Convex limit reached', description: 'Your plan’s managed backends are all in use. Choose another backend.' },
  convex_requires_pro: { title: 'Managed Convex needs Pro or Max', description: 'Choose your own Convex account instead.' },
  managed_convex_disabled: { title: 'Managed Convex is unavailable', description: 'Choose your own Convex account instead.' },
  swift_requires_pro: { title: 'Swift isn’t available', description: 'This hackathon doesn’t include Swift projects.' },
};

function useStartFeedback() {
  const { toast } = useToast();
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const error = params.get('error');
    const connected = params.get('convex_connected') === '1';
    const convexError = params.get('convex_error');
    if (!error && !connected && !convexError) return;
    if (error) toast(START_ERRORS[error] ?? { title: 'The project didn’t start', description: 'Something went wrong. Try again.' });
    if (connected) toast({ title: 'Convex connected', description: 'Send your prompt again to start the project on it.' });
    if (convexError) toast({ title: 'Convex wasn’t connected', description: 'Try connecting again, or choose another backend.' });
    params.delete('error');
    params.delete('convex_connected');
    params.delete('convex_error');
    const rest = params.toString();
    window.history.replaceState(window.history.state, '', rest ? `/hackathon?${rest}` : '/hackathon');
  }, [toast]);
}

function EventView({ hackathon, event, clock }: { hackathon: UseHackathon; event: HackathonPublic; clock: HackathonClock }) {
  const { state } = hackathon;
  const me = state.me;
  const removed = me?.status === 'removed';
  const competing = me?.status === 'active';
  const status = clock.status;
  useStartFeedback();

  const [submitOpen, setSubmitOpen] = useSubmitPrompt(state, competing ? clock : null);
  const [preselectId, setPreselectId] = useState<string | null>(null);
  const openSubmit = (projectId: string | null = null) => {
    setPreselectId(projectId);
    setSubmitOpen(true);
  };
  const spoken = useClockAnnouncement(clock);

  // Shown here in full, so the editor has no need to pop it up again.
  const announcement = event.announcement;
  const announcementId = announcement?.id ?? null;
  useEffect(() => {
    if (announcementId) markAnnouncementSeen(event.id, announcementId);
  }, [event.id, announcementId]);

  const submissionsOpen = competing && !event.submissionsLocked && (status === 'live' || status === 'paused' || status === 'ended');
  const submittedProject = state.projects.find((p) => p.id === me?.submittedProjectId) ?? null;
  // The server sends the lineup only while it can still be used.
  const showLineup = !removed && (status === 'open' || status === 'live' || status === 'paused');
  const building = status === 'open' || status === 'live' || status === 'paused';
  const composerReason =
    status === 'open'
      ? 'You can start a project once the organizer starts the clock.'
      : status === 'paused'
        ? 'The clock is paused. You can start a project when it resumes.'
        : null;

  return (
    <>
      <section className="relative mx-auto max-w-3xl pt-2 text-center sm:pt-8">
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1.5">
          <Badge tone={STATUS_TONE[status]}>{STATUS_LABEL[status]}</Badge>
          <span className="inline-flex items-center gap-1.5 text-xs text-muted">
            <Users aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            <span className="tabular-nums">
              {event.participantCount} {event.participantCount === 1 ? 'contestant' : 'contestants'}
            </span>
          </span>
        </div>
        <h1
          className={cn(
            serif.className,
            'mt-4 text-4xl leading-[1.05] tracking-tight text-fg [overflow-wrap:anywhere] sm:text-6xl md:text-7xl',
          )}
        >
          {event.name}
        </h1>
        {event.tagline && (
          <p className="mx-auto mt-4 max-w-2xl text-base leading-relaxed text-muted [overflow-wrap:anywhere] sm:text-lg">{event.tagline}</p>
        )}
        <span role="status" className="sr-only">
          {spoken}
        </span>

        {removed && (
          <Notice tone="danger" role="alert" className="mx-auto mt-8 max-w-xl text-left">
            <span className="font-medium">The organizer removed you from this hackathon.</span> Its models are no longer
            available to you, and you can&apos;t submit a project. Your projects are still yours.
          </Notice>
        )}

        {status === 'live' || status === 'paused' ? (
          <HeroClock clock={clock} />
        ) : status === 'open' ? (
          <p className="mt-8 inline-flex items-center gap-2 text-sm text-muted">
            <span aria-hidden="true" className="relative flex size-2">
              <span className="absolute inline-flex size-full rounded-full bg-info-solid opacity-60 motion-safe:animate-ping" />
              <span className="relative inline-flex size-2 rounded-full bg-info-solid" />
            </span>
            Waiting for the organizer to start the clock · {formatWindow(clock.totalMs / 60_000)} to build
          </p>
        ) : status !== 'complete' ? (
          <PhaseCard
            event={event}
            clock={clock}
            competing={competing}
            submittedProject={submittedProject}
            hasProjects={state.projects.length > 0}
            onSubmit={() => openSubmit()}
          />
        ) : null}

        {announcement && (
          <Notice tone="info" className="mx-auto mt-6 flex max-w-xl items-start gap-2.5 text-left">
            <Megaphone aria-hidden="true" className="mt-0.5 size-4 shrink-0" strokeWidth={1.75} />
            <div className="min-w-0">
              <p className="text-xs font-medium">
                From the organizer
                <span className="font-normal opacity-80"> · {announcementTime(announcement.at, state.serverNow)}</span>
              </p>
              <p className="mt-0.5 whitespace-pre-wrap text-fg [overflow-wrap:anywhere]">{announcement.text}</p>
            </div>
          </Notice>
        )}

        {competing && building && (
          <div className="relative z-20 mt-8 max-sm:px-1.5">
            <HackathonComposer
              event={event}
              models={state.models}
              defaultModelId={state.defaultModelId}
              disabledReason={composerReason}
            />
          </div>
        )}
      </section>

      {status === 'complete' && (
        <div className="mx-auto mt-10 max-w-3xl">
          <Results results={state.results} />
        </div>
      )}

      <div className={cn('mt-16 grid items-start gap-10 border-t border-border pt-10', showLineup && 'lg:grid-cols-[minmax(0,1fr)_19rem]')}>
        <div className={cn('min-w-0 space-y-10', !showLineup && 'mx-auto w-full max-w-4xl')}>
          <Projects
            projects={state.projects}
            submittedId={me?.submittedProjectId ?? null}
            now={state.serverNow || Date.now()}
            canSubmit={submissionsOpen}
            waiting={status === 'open'}
            onSubmit={openSubmit}
          />

          {event.brief?.trim() && (
            <section>
              <SectionHeader title="The brief" />
              <Card className="mt-3 px-5 py-4 text-sm text-fg">
                {/* Organizer's text: rendered as React nodes, never as HTML. */}
                <Markdown content={event.brief} />
              </Card>
            </section>
          )}
        </div>

        {showLineup && (
          <aside className="min-w-0">
            <Lineup models={state.models} allowPersonalModels={event.allowPersonalModels} />
            <ProjectRules event={event} />
          </aside>
        )}
      </div>

      <HackathonSubmitDialog
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        hackathon={hackathon}
        preselectId={preselectId}
      />
    </>
  );
}

/* ---------------------------------- clock --------------------------------- */

function HeroClock({ clock }: { clock: HackathonClock }) {
  const paused = clock.status === 'paused';
  const urgency = clockUrgency(clock);
  return (
    <div className="mx-auto mt-8 max-w-md">
      <p className="text-[13px] font-medium text-muted">{paused ? 'Paused by the organizer' : 'Time left'}</p>
      <p
        role="timer"
        aria-label="Time left"
        className={cn(
          'mt-1 font-mono text-5xl font-semibold leading-none tracking-tight tabular-nums sm:text-6xl',
          urgency === 'danger' ? 'text-danger' : urgency === 'warning' ? 'text-warning' : urgency === 'paused' ? 'text-muted' : 'text-fg',
        )}
      >
        {formatCountdown(clock.remainingMs)}
      </p>
      <div aria-hidden="true" className="mt-5 h-1.5 overflow-hidden rounded-full bg-soft">
        <div
          className={cn(
            'h-full origin-left rounded-full motion-safe:transition-transform motion-safe:duration-1000 motion-safe:ease-linear',
            URGENCY_BAR[urgency],
          )}
          style={{ transform: `scaleX(${clock.progress})` }}
        />
      </div>
      <div className="mt-2.5 flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-muted">
        <span>{formatWindow(clock.totalMs / 60_000)} to build</span>
        <span>{paused ? 'The clock picks up where it stopped.' : clock.endsAt ? `Ends at ${timeOfDay(clock.endsAt)}` : null}</span>
      </div>
    </div>
  );
}

/** Time's up and judging: what happens now, and the submission. */
function PhaseCard({
  event,
  clock,
  competing,
  submittedProject,
  hasProjects,
  onSubmit,
}: {
  event: HackathonPublic;
  clock: HackathonClock;
  competing: boolean;
  submittedProject: HackathonProjectPublic | null;
  hasProjects: boolean;
  onSubmit: () => void;
}) {
  const status = clock.status;
  let title: string;
  let body: ReactNode;
  let action: ReactNode = null;
  if (status === 'ended') {
    title = 'Time’s up';
    if (!competing) {
      body = 'The build window is over.';
    } else if (event.submissionsLocked) {
      body = submittedProject
        ? `Submissions are closed. You submitted ${submittedProject.name}.`
        : 'Submissions are closed. You didn’t submit a project.';
    } else if (submittedProject) {
      body = `You submitted ${submittedProject.name}. You can change it until judging starts.`;
      action = (
        <Button variant="secondary" onClick={onSubmit}>
          Change submission
        </Button>
      );
    } else if (hasProjects) {
      body = 'Choose the project you want the judges to see. You can change it until judging starts.';
      action = <Button onClick={onSubmit}>Choose your submission</Button>;
    } else {
      body = 'You have no hackathon projects to submit. Only projects started for the hackathon can be entered.';
    }
  } else {
    title = 'The judges are looking at the submissions';
    body = !competing
      ? 'Results show up here when they are announced.'
      : submittedProject
        ? `You submitted ${submittedProject.name}. Results show up here when they are announced.`
        : 'You didn’t submit a project. Results show up here when they are announced.';
  }

  return (
    <Card className="mx-auto mt-8 max-w-xl px-5 py-6 shadow-xs sm:px-8">
      <h2 className="text-lg font-semibold tracking-tight text-fg">{title}</h2>
      <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed text-muted [overflow-wrap:anywhere]">{body}</p>
      {action && <div className="mt-4 flex justify-center">{action}</div>}
    </Card>
  );
}

/** What contestants may start, as the organizer set it. */
function ProjectRules({ event }: { event: HackathonPublic }) {
  const platforms = event.platforms === 'both' ? 'Web and Swift' : event.platforms === 'web' ? 'Web' : 'Swift';
  const backend =
    event.backend === 'off'
      ? 'No backends: projects are frontend only.'
      : event.databaseSource === 'hackathon'
        ? event.backend === 'required'
          ? 'Every project gets a database from the hackathon.'
          : 'A database from the hackathon, if you want one.'
        : event.backend === 'required'
          ? 'Every project needs a backend: your plan’s or your own Convex.'
          : 'Your usual backend options.';
  return (
    <section className="mt-8">
      <SectionHeader title="Projects" />
      <dl className="mt-3 space-y-2 text-[13px] leading-relaxed">
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted">Platforms</dt>
          <dd className="min-w-0 text-fg">{platforms}</dd>
        </div>
        <div className="flex gap-2">
          <dt className="w-20 shrink-0 text-muted">Backend</dt>
          <dd className="min-w-0 text-fg">{backend}</dd>
        </div>
      </dl>
    </section>
  );
}

/* --------------------------------- projects -------------------------------- */

function Projects({
  projects,
  submittedId,
  now,
  canSubmit,
  waiting,
  onSubmit,
}: {
  projects: HackathonProjectPublic[];
  submittedId: string | null;
  now: number;
  canSubmit: boolean;
  /** The clock hasn't started: there can be no projects yet. */
  waiting: boolean;
  onSubmit: (projectId: string) => void;
}) {
  return (
    <section>
      <SectionHeader
        title="Your projects"
        description={projects.length > 0 ? 'One of these is your submission. Only projects started for the hackathon can be entered.' : undefined}
      />
      {projects.length === 0 ? (
        <Card className="mt-3 border-dashed bg-transparent px-5 py-8 text-center">
          <p className="text-sm font-medium text-fg">No projects yet</p>
          <p className="mx-auto mt-1 max-w-sm text-[13px] leading-relaxed text-muted">
            {waiting
              ? 'Projects you start here after the clock starts show up here.'
              : 'Projects you start from this page while the clock runs show up here. Only those can be submitted.'}
          </p>
        </Card>
      ) : (
        <ul className="mt-3 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {projects.map((project) => {
            const submitted = project.id === submittedId;
            const updated = timeAgo(project.updatedAt, now);
            return (
              <li
                key={project.id}
                className={cn(
                  'flex min-w-0 flex-col overflow-hidden rounded-xl border bg-surface shadow-xs',
                  submitted ? 'border-success-border' : 'border-border',
                )}
              >
                <ProjectThumb url={project.thumbnailUrl} className="aspect-video border-b border-border" />
                <div className="flex flex-1 flex-col gap-3 p-3.5">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-fg">{project.name || 'Untitled project'}</p>
                    <p className="mt-0.5 truncate text-xs text-muted">{updated ? `Updated ${updated}` : 'Not edited yet'}</p>
                  </div>
                  <div className="mt-auto flex flex-wrap items-center gap-2">
                    <Link href={`/workspace/${project.id}`} className={buttonClass({ variant: 'secondary', size: 'sm' })}>
                      Open
                      <ArrowUpRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    </Link>
                    {submitted ? (
                      <>
                        <Badge tone="success" className="ml-auto">
                          <Check aria-hidden="true" className="size-3" strokeWidth={2.5} />
                          Submitted
                        </Badge>
                        {canSubmit && (
                          <Button variant="ghost" size="sm" onClick={() => onSubmit(project.id)} aria-label={`Change your submission (now ${project.name})`}>
                            Change
                          </Button>
                        )}
                      </>
                    ) : (
                      canSubmit && (
                        <Button variant="outline" size="sm" className="ml-auto" onClick={() => onSubmit(project.id)}>
                          Submit this one
                        </Button>
                      )
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/* ---------------------------------- models --------------------------------- */

function Lineup({ models, allowPersonalModels }: { models: HackathonModelPublic[]; allowPersonalModels: boolean }) {
  return (
    <section>
      <SectionHeader title="Models" />
      <p className="mt-1 text-[13px] leading-relaxed text-muted">
        {allowPersonalModels
          ? 'Provided by the hackathon. You can also use models from your own Claude or ChatGPT sign-in or your own API keys.'
          : 'Provided by the hackathon. Hackathon projects use these only; your own models are switched off for them.'}
      </p>
      {models.length === 0 ? (
        <Card className="mt-3 border-dashed bg-transparent px-4 py-5 text-[13px] leading-relaxed text-muted">
          The organizer hasn&apos;t switched on any models yet.
        </Card>
      ) : (
        <ul className="mt-3 space-y-2">
          {models.map((model) => (
            <li
              key={model.id}
              className={cn('flex items-start gap-3 rounded-xl border border-border bg-surface px-3 py-2.5', model.exhausted && 'bg-transparent')}
            >
              <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-elevated', model.exhausted && 'opacity-60')}>
                <HackathonGlyph glyph={model.glyph} size={18} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className={cn('min-w-0 text-sm font-medium [overflow-wrap:anywhere]', model.exhausted ? 'text-muted' : 'text-fg')}>
                    {model.label}
                  </span>
                  {model.exhausted && <Badge tone="warning">Used up</Badge>}
                </span>
                {model.description && (
                  <span className="mt-0.5 block text-xs leading-relaxed text-muted [overflow-wrap:anywhere]">{model.description}</span>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/* --------------------------------- results --------------------------------- */

function Results({ results }: { results: HackathonStateResponse['results'] }) {
  const mine = results.filter((r) => r.winner?.isMe);
  return (
    <section>
      {mine.length > 0 && <WinnerBanner awards={mine} />}
      <SectionHeader title="Results" description={results.length > 0 ? 'Awards appear here as the organizer announces them.' : undefined} />
      {results.length === 0 ? (
        <Card className="mt-3 border-dashed bg-transparent px-5 py-8 text-center text-[13px] leading-relaxed text-muted">
          The hackathon is over. The organizer hasn&apos;t published any awards here.
        </Card>
      ) : (
        <ul className="mt-3 space-y-2">
          {results.map((result) => {
            const winner = result.winner;
            return (
              <li
                key={result.awardId}
                className={cn(
                  'flex items-center gap-3.5 rounded-xl border px-4 py-3',
                  winner?.isMe ? 'border-accent/40 bg-accent-soft' : 'border-border bg-surface',
                )}
              >
                <span
                  className={cn(
                    'flex size-9 shrink-0 items-center justify-center rounded-lg border',
                    winner ? 'border-accent/25 bg-accent-soft text-accent' : 'border-border bg-elevated text-subtle',
                  )}
                >
                  <Trophy aria-hidden="true" className="size-4" strokeWidth={1.75} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-medium text-muted [overflow-wrap:anywhere]">{result.title}</p>
                  {winner ? (
                    <p className="mt-0.5 text-sm text-fg [overflow-wrap:anywhere]">
                      <span className="font-semibold">{winner.displayName}</span>
                      {winner.projectName && <span className="text-muted"> · {winner.projectName}</span>}
                    </p>
                  ) : (
                    <p className="mt-0.5 text-sm text-subtle">To be announced</p>
                  )}
                </div>
                {winner?.isMe && <Badge tone="accent">You</Badge>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const CONFETTI_COLORS = ['bg-accent', 'bg-success-solid', 'bg-warning-solid', 'bg-info-solid', 'bg-danger-solid'];
const CONFETTI_PIECES = 22;

// Plays once when the banner appears (the moment the organizer reveals the
// award, for someone watching). Hidden entirely for reduced motion.
const CONFETTI_CSS = `
@keyframes hk-confetti {
  0% { opacity: 0; transform: translate3d(0, -12px, 0) rotate(0deg); }
  12% { opacity: 1; }
  100% { opacity: 0; transform: translate3d(var(--hk-drift), var(--hk-fall), 0) rotate(var(--hk-spin)); }
}
.hk-confetti > i {
  position: absolute;
  top: 0;
  width: 6px;
  height: 10px;
  border-radius: 1px;
  opacity: 0;
  animation: hk-confetti var(--hk-time) cubic-bezier(0.2, 0.6, 0.4, 1) var(--hk-delay) 1 both;
}
@media (prefers-reduced-motion: reduce) {
  .hk-confetti { display: none; }
}
`;

function WinnerBanner({ awards }: { awards: HackathonResultPublic[] }) {
  const titles = awards.map((a) => a.title);
  const list = titles.length > 1 ? `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}` : titles[0];
  return (
    <div className="relative mb-6 overflow-hidden rounded-xl border border-accent/40 bg-accent-soft px-5 py-5 sm:px-7 sm:py-6">
      <style>{CONFETTI_CSS}</style>
      <div aria-hidden="true" className="hk-confetti pointer-events-none absolute inset-0">
        {Array.from({ length: CONFETTI_PIECES }, (_, i) => (
          <i
            key={i}
            className={CONFETTI_COLORS[i % CONFETTI_COLORS.length]}
            style={
              {
                left: `${(i * 37 + 11) % 100}%`,
                '--hk-drift': `${((i * 53) % 61) - 30}px`,
                '--hk-fall': `${110 + ((i * 29) % 70)}px`,
                '--hk-spin': `${(i % 2 ? 1 : -1) * (200 + ((i * 71) % 320))}deg`,
                '--hk-time': `${1.7 + (i % 5) * 0.22}s`,
                '--hk-delay': `${(i % 8) * 0.09}s`,
              } as CSSProperties
            }
          />
        ))}
      </div>
      <div className="relative flex items-start gap-4">
        <span className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-bg text-accent">
          <Trophy aria-hidden="true" className="size-5" strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-semibold tracking-tight text-fg">You won</h2>
          <p className="mt-0.5 text-sm leading-relaxed text-fg [overflow-wrap:anywhere]">
            {list}. Congratulations.
          </p>
        </div>
      </div>
    </div>
  );
}
