'use client';

import { useId, useState } from 'react';
import { CircleCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/badge';
import { Dialog } from '@/components/ui/dialog';
import { Field, TextArea } from '@/components/ui/field';
import type { HackathonProjectPublic, HackathonPublic, HackathonStateResponse } from '@/lib/hackathon/shared';
import type { UseHackathon } from '../use-hackathon';
import { ProjectThumb, timeAgo } from './shared';

const NOTE_MAX = 280;

type Me = NonNullable<HackathonStateResponse['me']>;

/**
 * Where a contestant chooses the one project the judges see. Used by the
 * editor's strip and the Hackathon page. `preselectId` is a project the
 * contestant just pointed at ("Submit this one"); `currentProjectId` is the
 * project open in the editor, offered when nothing is submitted yet.
 */
export function HackathonSubmitDialog({
  open,
  onClose,
  hackathon,
  preselectId,
  currentProjectId,
}: {
  open: boolean;
  onClose: () => void;
  hackathon: UseHackathon;
  preselectId?: string | null;
  currentProjectId?: string | null;
}) {
  const { state } = hackathon;
  if (!open || !state.hackathon || !state.me) return null;
  // Mounted per opening, so the choice starts from what is submitted now.
  return (
    <SubmitDialog
      onClose={onClose}
      event={state.hackathon}
      me={state.me}
      projects={state.projects}
      preselectId={preselectId ?? null}
      currentProjectId={currentProjectId ?? null}
      refresh={hackathon.refresh}
    />
  );
}

function SubmitDialog({
  onClose,
  event,
  me,
  projects,
  preselectId,
  currentProjectId,
  refresh,
}: {
  onClose: () => void;
  event: HackathonPublic;
  me: Me;
  projects: HackathonProjectPublic[];
  preselectId: string | null;
  currentProjectId: string | null;
  refresh: () => Promise<void>;
}) {
  const submittedProject = projects.find((p) => p.id === me.submittedProjectId) ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(
    () =>
      projects.find((p) => p.id === preselectId)?.id ??
      submittedProject?.id ??
      projects.find((p) => p.id === currentProjectId)?.id ??
      (projects.length === 1 ? projects[0].id : null),
  );
  const [note, setNote] = useState(me.submissionNote ?? '');
  const [busy, setBusy] = useState<'submit' | 'withdraw' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ kind: 'submitted'; name: string } | { kind: 'withdrawn' } | null>(null);
  // Read once: "updated 4 minutes ago" should not tick while someone is choosing.
  const [openedAt] = useState(() => Date.now());
  const groupName = useId();
  const noteId = useId();

  const selected = projects.find((p) => p.id === selectedId) ?? null;
  const unchanged =
    Boolean(submittedProject) && selected?.id === submittedProject?.id && note.trim() === (me.submissionNote ?? '').trim();

  const send = async (projectId: string | null) => {
    setBusy(projectId ? 'submit' : 'withdraw');
    setError(null);
    try {
      const res = await fetch('/api/hackathon/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hackathonId: event.id, projectId, note: projectId ? note.trim() : null }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setError(body.error || "Couldn't save your submission. Try again.");
        return;
      }
      await refresh();
      // That answer may have been on its way before the change was saved; ask once more.
      void refresh();
      setOutcome(projectId ? { kind: 'submitted', name: selected?.name ?? 'Your project' } : { kind: 'withdrawn' });
    } catch (err) {
      console.error('Hackathon submission failed:', err);
      setError("Couldn't reach Botflow. Check your connection and try again.");
    } finally {
      setBusy(null);
    }
  };

  if (outcome) {
    return (
      <Dialog
        open
        onClose={onClose}
        size="sm"
        title={outcome.kind === 'submitted' ? 'Submitted' : 'Submission withdrawn'}
        footer={
          <Button data-autofocus onClick={onClose}>
            Done
          </Button>
        }
      >
        <div role="status" className="flex items-start gap-3">
          {outcome.kind === 'submitted' && (
            <CircleCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-success" strokeWidth={1.75} />
          )}
          <p className="min-w-0 text-sm leading-relaxed text-fg [overflow-wrap:anywhere]">
            {outcome.kind === 'submitted' ? (
              <>
                <span className="font-medium">{outcome.name}</span> is in. You can change it until judging starts.
              </>
            ) : (
              'Nothing is entered for you now. You can submit a project until judging starts.'
            )}
          </p>
        </div>
      </Dialog>
    );
  }

  if (event.submissionsLocked) {
    return (
      <Dialog
        open
        onClose={onClose}
        size="sm"
        title="Your submission"
        description="Submissions are closed."
        footer={
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        {submittedProject ? (
          <div className="space-y-3">
            <ProjectRow project={submittedProject} now={openedAt} />
            {me.submissionNote && (
              <p className="text-[13px] leading-relaxed text-muted [overflow-wrap:anywhere]">{me.submissionNote}</p>
            )}
          </div>
        ) : (
          <p className="text-sm leading-relaxed text-muted">
            {me.submittedProjectId
              ? 'The project you submitted is no longer available.'
              : "You didn't submit a project for this hackathon."}
          </p>
        )}
      </Dialog>
    );
  }

  if (projects.length === 0) {
    return (
      <Dialog
        open
        onClose={onClose}
        size="sm"
        title="Choose your submission"
        footer={
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        <p className="text-sm leading-relaxed text-muted">
          You have no hackathon projects yet. Only projects created during the hackathon can be entered.
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title="Choose your submission"
      description="Pick the one project the judges will see. You can change it until judging starts."
      footer={
        <>
          {submittedProject && (
            <Button
              variant="danger-outline"
              className="sm:mr-auto"
              disabled={busy !== null}
              onClick={() => void send(null)}
            >
              {busy === 'withdraw' ? 'Withdrawing…' : 'Withdraw'}
            </Button>
          )}
          <Button variant="secondary" disabled={busy !== null} onClick={onClose} className="max-sm:hidden">
            Cancel
          </Button>
          <Button disabled={!selected || busy !== null || unchanged} onClick={() => selected && void send(selected.id)}>
            {busy === 'submit' ? 'Submitting…' : submittedProject ? 'Update submission' : 'Submit'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <fieldset disabled={busy !== null} className="min-w-0">
          <legend className="sr-only">Your hackathon projects</legend>
          <div className="space-y-2">
            {projects.map((project) => (
              <label
                key={project.id}
                className="group flex cursor-pointer items-center gap-3 rounded-xl border border-border bg-surface p-2 pr-3 transition-colors hover:border-border-strong has-[:checked]:border-accent has-[:checked]:bg-accent-soft has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-accent/25"
              >
                <input
                  type="radio"
                  name={groupName}
                  className="sr-only"
                  checked={selectedId === project.id}
                  onChange={() => setSelectedId(project.id)}
                />
                <ProjectRow
                  project={project}
                  now={openedAt}
                  bare
                  tag={project.id === submittedProject?.id ? 'Submitted' : project.id === currentProjectId ? 'Open now' : null}
                />
                <span
                  aria-hidden="true"
                  className="flex size-4 shrink-0 items-center justify-center rounded-full border border-control bg-bg group-has-[:checked]:border-accent"
                >
                  <span className="size-2 rounded-full bg-accent opacity-0 group-has-[:checked]:opacity-100" />
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <Field
          label="One line about it"
          htmlFor={noteId}
          hint={
            <span className="flex justify-between gap-3">
              <span>Optional. The judges see it next to your project.</span>
              <span className="shrink-0 tabular-nums">
                {note.length}/{NOTE_MAX}
              </span>
            </span>
          }
        >
          <TextArea
            id={noteId}
            rows={2}
            maxLength={NOTE_MAX}
            value={note}
            disabled={busy !== null}
            onChange={(e) => setNote(e.target.value.replace(/\s*\n\s*/g, ' ').slice(0, NOTE_MAX))}
            placeholder="What it does, in a sentence"
            className="min-h-0 resize-none"
          />
        </Field>

        {error && (
          <Notice tone="danger" role="alert">
            {error}
          </Notice>
        )}
      </div>
    </Dialog>
  );
}

/** Thumbnail, name and age of one project; `bare` drops the frame for use inside a selectable card. */
function ProjectRow({
  project,
  now,
  bare,
  tag,
}: {
  project: HackathonProjectPublic;
  now: number;
  bare?: boolean;
  tag?: string | null;
}) {
  const updated = timeAgo(project.updatedAt, now);
  const row = (
    <>
      <ProjectThumb url={project.thumbnailUrl} className="aspect-video w-20 shrink-0 rounded-lg border border-border" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{project.name || 'Untitled project'}</span>
        <span className="block truncate text-xs text-muted">
          {tag ? `${tag} · ` : ''}
          {updated ? `Updated ${updated}` : 'Not edited yet'}
        </span>
      </span>
    </>
  );
  if (bare) return row;
  return <div className="flex items-center gap-3 rounded-xl border border-border bg-surface p-2 pr-3">{row}</div>;
}
