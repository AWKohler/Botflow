'use client';

/**
 * One submission per slide, with the project itself running in a frame the
 * organizer can click through.
 *
 * A preview address is a capability URL: it goes into the iframe's `src` and
 * nowhere else (never the console, never an error message).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Keyboard, Loader2, Power, RotateCw } from 'lucide-react';
import { BrandMark } from '@/components/site/SiteHeader';
import { adminApi } from '@/components/hackathon/admin/data';
import type { AdminProject } from '@/lib/hackathon/admin-types';
import type { Slide } from '../model';
import { Quiet, u } from '../parts';

export interface WakeState {
  status: 'waking' | 'ready' | 'failed';
  previewUrl?: string;
  error?: string;
}

export interface ProjectWaker {
  state: Record<string, WakeState>;
  /** Start (or restart) a project's dev server. A second call while one is running does nothing. */
  wake: (projectId: string) => void;
}

/** Starts sleeping projects for the showcase and remembers how each attempt went. */
export function useProjectWaker(hackathonId: string): ProjectWaker {
  const [state, setState] = useState<Record<string, WakeState>>({});
  const inflight = useRef(new Set<string>());
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const wake = useCallback(
    (projectId: string) => {
      if (inflight.current.has(projectId)) return;
      inflight.current.add(projectId);
      setState((prev) => ({ ...prev, [projectId]: { status: 'waking' } }));
      adminApi<{ ok: true; previewUrl: string }>(`/${hackathonId}/projects/${projectId}`, { method: 'POST' })
        .then((result) => {
          if (alive.current) setState((prev) => ({ ...prev, [projectId]: { status: 'ready', previewUrl: result.previewUrl } }));
        })
        .catch((err: unknown) => {
          const error = err instanceof Error && err.message ? err.message : "The project didn't start.";
          if (alive.current) setState((prev) => ({ ...prev, [projectId]: { status: 'failed', error } }));
        })
        .finally(() => {
          inflight.current.delete(projectId);
        });
    },
    [hackathonId],
  );

  return { state, wake };
}

function runningUrl(project: AdminProject): string | null {
  return project.devServer.running ? project.devServer.previewUrl : null;
}

function formatScore(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function Thumbnail({ project }: { project: AdminProject }) {
  if (project.thumbnailUrl) {
    // eslint-disable-next-line @next/next/no-img-element
    return <img src={project.thumbnailUrl} alt="" className="stg-frame-thumb" />;
  }
  return (
    <div className="stg-frame-blank" aria-hidden="true">
      {project.name.trim().charAt(0).toUpperCase() || '·'}
    </div>
  );
}

function SlideView({
  slide,
  position,
  total,
  showScores,
  waker,
  onTakeKeys,
}: {
  slide: Slide;
  position: number;
  total: number;
  showScores: boolean;
  waker: ProjectWaker;
  onTakeKeys: () => void;
}) {
  const { project } = slide;
  const attempt = waker.state[project.id];
  const wakeProject = waker.wake;
  const liveUrl = runningUrl(project);
  const wokenUrl = attempt?.status === 'ready' ? (attempt.previewUrl ?? null) : null;

  // The address is fixed once the slide has one: a poll that reports the same
  // server under a new URL must not reload the app mid-demo. Only an explicit
  // restart replaces it.
  const [frameUrl, setFrameUrl] = useState<string | null>(wokenUrl ?? liveUrl);
  const [reloads, setReloads] = useState(0);
  const [loadedKey, setLoadedKey] = useState('');
  const [keysInApp, setKeysInApp] = useState(false);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (wokenUrl) setFrameUrl(wokenUrl);
    else if (liveUrl) setFrameUrl((prev) => prev ?? liveUrl);
  }, [wokenUrl, liveUrl]);

  // Asleep and never tried: start it. Once per project; after a failure the
  // organizer decides (Retry).
  useEffect(() => {
    if (!liveUrl && !attempt) wakeProject(project.id);
  }, [liveUrl, attempt, project.id, wakeProject]);

  // Focus inside the cross-origin frame takes the keyboard away from the
  // stage, silently. Notice it, so the header can offer the keys back.
  useEffect(() => {
    const check = () => setKeysInApp(Boolean(frame.current) && document.activeElement === frame.current);
    const soon = () => window.setTimeout(check, 0);
    window.addEventListener('blur', soon);
    window.addEventListener('focus', soon);
    const timer = window.setInterval(check, 700);
    return () => {
      window.removeEventListener('blur', soon);
      window.removeEventListener('focus', soon);
      window.clearInterval(timer);
    };
  }, []);

  const frameKey = `${reloads}:${frameUrl ?? ''}`;
  const loaded = loadedKey === frameKey;
  const waking = attempt?.status === 'waking';
  const failed = attempt?.status === 'failed';

  return (
    <div className="flex h-full flex-col">
      <header className="stg-slide-head" onPointerDown={onTakeKeys}>
        <div className="min-w-0 flex-1">
          <p className="stg-label">
            Submission {position} of {total}
          </p>
          <h2 className="stg-slide-title">
            <span className="stg-slide-project truncate">{project.name}</span>
            <span className="stg-slide-by truncate">by {slide.name}</span>
          </h2>
          {slide.note ? <p className="stg-slide-note stg-clamp-2">{slide.note}</p> : null}
        </div>

        <div className="stg-slide-side">
          {showScores ? (
            <div className="stg-score" aria-label="Score">
              {slide.scored && slide.rank != null && slide.total != null ? (
                <>
                  <span className="stg-score-rank">#{slide.rank}</span>
                  <span className="tabular-nums">
                    {formatScore(slide.total)}
                    {slide.maxTotal ? <span className="stg-faint"> / {formatScore(slide.maxTotal)}</span> : null}
                  </span>
                </>
              ) : (
                <span className="stg-faint">Not scored yet</span>
              )}
            </div>
          ) : null}
          {keysInApp ? (
            <button type="button" className="stg-keys" onClick={onTakeKeys}>
              <Keyboard aria-hidden="true" />
              Keys are in the app. Click here to take them back.
            </button>
          ) : null}
          <div className="stg-slide-tools">
            {frameUrl ? (
              <button type="button" className="stg-tool" onClick={() => setReloads((n) => n + 1)} aria-label="Reload the project" title="Reload the project">
                <RotateCw aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="stg-tool"
              onClick={() => wakeProject(project.id)}
              disabled={waking}
              aria-label="Restart the project's dev server"
              title="Restart the project's dev server"
            >
              {waking ? <Loader2 className="stg-spin" aria-hidden="true" /> : <Power aria-hidden="true" />}
            </button>
          </div>
          <span className="stg-brand stg-slide-brand" aria-hidden="true">
            <BrandMark className="stg-brand-mark" />
          </span>
        </div>
      </header>

      <div className="stg-frame" data-focused={keysInApp || undefined}>
        {frameUrl ? (
          <>
            <iframe
              key={frameKey}
              ref={frame}
              src={frameUrl}
              title={`${project.name} by ${slide.name}`}
              sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"
              referrerPolicy="no-referrer"
              className="stg-frame-app"
              onLoad={() => setLoadedKey(frameKey)}
            />
            {!loaded ? (
              <div className="stg-frame-veil">
                <Thumbnail project={project} />
                <div className="stg-frame-status">
                  <Loader2 className="stg-spin" aria-hidden="true" />
                  <span>Loading the project…</span>
                </div>
              </div>
            ) : null}
          </>
        ) : (
          <div className="stg-frame-veil" data-solid>
            <Thumbnail project={project} />
            {failed ? (
              <div className="stg-frame-status" role="alert">
                <span>{attempt?.error ?? "The project didn't start."}</span>
                <button type="button" className="stg-retry" onClick={() => wakeProject(project.id)}>
                  <RotateCw aria-hidden="true" />
                  Try again
                </button>
              </div>
            ) : (
              <div className="stg-frame-status" role="status">
                <Loader2 className="stg-spin" aria-hidden="true" />
                <span>Waking the project…</span>
                <span className="stg-frame-hint">This can take a minute.</span>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ShowcaseScene({
  slides,
  index,
  direction,
  showScores,
  waker,
  loading,
  onTakeKeys,
  animate,
}: {
  slides: Slide[];
  index: number;
  /** Which way the last move went, for the slide transition. */
  direction: 1 | -1;
  showScores: boolean;
  waker: ProjectWaker;
  loading: boolean;
  /** Give the keyboard back to the stage. */
  onTakeKeys: () => void;
  animate: boolean;
}) {
  const slide = slides[index] ?? null;
  const next = slides[index + 1] ?? null;
  const wakeProject = waker.wake;
  const nextId = next?.project.id ?? null;
  const nextNeedsWaking = Boolean(next && !runningUrl(next.project) && !waker.state[next.project.id]);

  // Start the next project while this one is on screen, so the show doesn't
  // stop for a minute between slides.
  useEffect(() => {
    if (nextId && nextNeedsWaking) wakeProject(nextId);
  }, [nextId, nextNeedsWaking, wakeProject]);

  if (!slide) {
    return loading ? (
      <Quiet title="Loading submissions…" />
    ) : (
      <Quiet title="No submissions yet">Projects appear here once contestants choose what to submit.</Quiet>
    );
  }

  const shift = animate ? `${direction * 3}%` : '0%';
  const back = animate ? `${direction * -3}%` : '0%';
  return (
    <div className="stg-showcase h-full">
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={slide.participantId}
          className="h-full"
          initial={{ opacity: 0, x: shift }}
          animate={{ opacity: 1, x: '0%' }}
          exit={{ opacity: 0, x: back }}
          transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
        >
          <SlideView slide={slide} position={index + 1} total={slides.length} showScores={showScores} waker={waker} onTakeKeys={onTakeKeys} />
        </motion.div>
      </AnimatePresence>
      {slides.length > 1 && slides.length <= 16 ? (
        <div className="stg-dots" style={{ bottom: u(0.7, 4) }} aria-hidden="true">
          {slides.map((s, i) => (
            <span key={s.participantId} className="stg-dot" data-on={i === index || undefined} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
