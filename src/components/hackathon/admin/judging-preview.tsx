'use client';

/**
 * A submission, opened for judging: the project's live preview when its dev
 * server is running, otherwise its thumbnail and a button to start it.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, ExternalLink, Globe, MonitorOff, Play, RotateCw } from 'lucide-react';
import type { AdminSubmission } from '@/lib/hackathon/admin-types';
import { Notice } from '@/components/ui/badge';
import { Button, buttonClass } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { adminApi } from './data';
import { Avatar, Spinner, errorText } from './lineup-parts';

export function SubmissionPreview({
  hackathonId,
  submission,
  position,
  onPrev,
  onNext,
  onClose,
  onStarted,
  scoring,
}: {
  hackathonId: string;
  /** null = closed. */
  submission: AdminSubmission | null;
  /** "2 of 7" */
  position: string | null;
  onPrev: (() => void) | null;
  onNext: (() => void) | null;
  onClose: () => void;
  /** A project was started: the list's copy of it is out of date. */
  onStarted: () => void;
  /** The current judge's score fields for this submission. */
  scoring: ReactNode;
}) {
  // Preview addresses of projects started from here, until the list catches up.
  const [started, setStarted] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reloads, setReloads] = useState(0);
  const project = submission?.project ?? null;
  const projectId = project?.id ?? null;

  useEffect(() => {
    setError(null);
    setReloads(0);
  }, [projectId]);

  const reported = project?.devServer?.running ? project.devServer.previewUrl : null;
  const previewUrl = projectId ? (started[projectId] ?? reported ?? null) : null;

  const start = async () => {
    if (!projectId || starting) return;
    setStarting(projectId);
    setError(null);
    try {
      const res = await adminApi<{ ok: boolean; previewUrl: string }>(`/${hackathonId}/projects/${projectId}`, { method: 'POST' });
      if (res.previewUrl) setStarted((prev) => ({ ...prev, [projectId]: res.previewUrl }));
      onStarted();
    } catch (err) {
      setError(errorText(err, 'The project didn’t start.'));
    } finally {
      setStarting(null);
    }
  };

  return (
    <Dialog
      open={submission !== null}
      onClose={onClose}
      size="xl"
      title={
        submission ? (
          <span className="flex min-w-0 items-center gap-2.5">
            <Avatar name={submission.name} imageUrl={submission.imageUrl} size={24} />
            <span className="min-w-0 truncate">
              {submission.name}
              <span className="font-normal text-muted"> · {project?.name ?? 'Untitled project'}</span>
            </span>
          </span>
        ) : undefined
      }
      description={submission?.note ? `“${submission.note}”` : undefined}
      footer={
        <>
          {position && <span className="mr-auto text-xs tabular-nums text-muted">{position}</span>}
          <Button variant="outline" onClick={() => onPrev?.()} disabled={!onPrev}>
            <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
            Previous
          </Button>
          <Button variant="outline" onClick={() => onNext?.()} disabled={!onNext}>
            Next
            <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
          </Button>
        </>
      }
    >
      {submission && project && (
        <div className="space-y-4">
          <div className="overflow-hidden rounded-xl border border-border bg-surface">
            {previewUrl ? (
              <iframe
                key={`${projectId}:${reloads}`}
                src={previewUrl}
                title={`${submission.name}: ${project.name}`}
                sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"
                referrerPolicy="no-referrer"
                // A page with no background of its own expects a white canvas.
                className="block h-[min(62dvh,42rem)] w-full bg-white"
              />
            ) : (
              <div className="relative flex h-[min(62dvh,42rem)] w-full flex-col items-center justify-center gap-4 p-6 text-center">
                {project.thumbnailUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={project.thumbnailUrl} alt="" className="absolute inset-0 h-full w-full object-cover object-top opacity-30" />
                ) : null}
                <div className="relative flex max-w-sm flex-col items-center gap-3 rounded-xl border border-border bg-bg/95 p-5 shadow-lg">
                  <span className="flex h-10 w-10 items-center justify-center rounded-xl border border-border bg-elevated text-muted">
                    <MonitorOff className="h-5 w-5" strokeWidth={1.75} />
                  </span>
                  <div>
                    <div className="text-sm font-semibold text-fg">{starting ? 'Starting the project…' : 'This project isn’t running'}</div>
                    <p className="mt-1 text-[13px] leading-relaxed text-muted">
                      {starting
                        ? 'Its sandbox is waking up and the dev server is starting. This can take a minute.'
                        : project.thumbnailUrl
                          ? 'Behind this is its last screenshot. Start it to see it live.'
                          : 'Start it to see it live.'}
                    </p>
                  </div>
                  <Button onClick={() => void start()} disabled={starting !== null}>
                    {starting ? <Spinner /> : <Play className="h-3.5 w-3.5" strokeWidth={2} />}
                    {starting ? 'Starting…' : 'Start it'}
                  </Button>
                </div>
              </div>
            )}
          </div>

          {error && (
            <Notice tone="danger" role="alert">
              {error}
            </Notice>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {previewUrl && (
              <>
                <a
                  href={previewUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  referrerPolicy="no-referrer"
                  className={buttonClass({ variant: 'outline', size: 'sm' })}
                >
                  <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Open in new tab
                </a>
                <Button variant="ghost" size="sm" onClick={() => setReloads((n) => n + 1)}>
                  <RotateCw className="h-3.5 w-3.5" strokeWidth={1.75} />
                  Reload
                </Button>
              </>
            )}
            {project.publishedUrl && (
              <a href={project.publishedUrl} target="_blank" rel="noopener noreferrer" className={buttonClass({ variant: 'outline', size: 'sm' })}>
                <Globe className="h-3.5 w-3.5" strokeWidth={1.75} />
                Published site
              </a>
            )}
          </div>

          <div className="rounded-xl border border-border bg-surface p-4">{scoring}</div>
        </div>
      )}
    </Dialog>
  );
}
