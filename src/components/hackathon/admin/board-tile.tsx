'use client';
/* eslint-disable @next/next/no-img-element */

/**
 * One contestant on the board: a picture of what they are building (their
 * dev server, live, when it is up) and a few words about what they are doing.
 */
import { useEffect, useRef, useState } from 'react';
import { MonitorOff } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';
import type { AdminParticipant, AdminProject } from '@/lib/hackathon/admin-types';
import { fmtMicros } from './data';
import { Avatar, excerpt, usageOf } from './parts';
import { PREVIEW_SANDBOX, currentProject, presenceOf, type PresenceKind } from './board-model';

/** The size a contestant's app is rendered at before it is scaled down to the tile. */
const FRAME_W = 1280;
const FRAME_H = 800;

/**
 * A contestant's dev server, drawn at desktop size and scaled to fit. The
 * iframe exists only while the tile is on screen (or close to it), so a board
 * of fifty contestants runs a handful of apps, not fifty.
 */
function LiveFrame({ url, title }: { url: string; title: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const resize = new ResizeObserver((entries) => setWidth(entries[0]?.contentRect.width ?? el.clientWidth));
    resize.observe(el);
    const seen = new IntersectionObserver((entries) => setNear(Boolean(entries[0]?.isIntersecting)), { rootMargin: '160px' });
    seen.observe(el);
    return () => {
      resize.disconnect();
      seen.disconnect();
    };
  }, []);

  return (
    <div ref={ref} className="absolute inset-0 overflow-hidden">
      {near && width > 0 && (
        <iframe
          src={url}
          title={title}
          sandbox={PREVIEW_SANDBOX}
          referrerPolicy="no-referrer"
          loading="lazy"
          tabIndex={-1}
          aria-hidden
          className="pointer-events-none absolute left-0 top-0 origin-top-left border-0"
          style={{ width: FRAME_W, height: FRAME_H, transform: `scale(${width / FRAME_W})` }}
        />
      )}
    </div>
  );
}

function Thumbnail({ project, quiet }: { project: AdminProject | null; quiet: string }) {
  const [failed, setFailed] = useState<string | null>(null);
  const src = project?.thumbnailUrl ?? null;
  if (src && failed !== src) {
    return (
      <img
        src={src}
        alt=""
        aria-hidden
        loading="lazy"
        onError={() => setFailed(src)}
        className="absolute inset-0 h-full w-full object-cover object-top"
      />
    );
  }
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 text-subtle">
      <MonitorOff aria-hidden className="h-5 w-5" strokeWidth={1.5} />
      <span className="text-xs">{quiet}</span>
    </div>
  );
}

const DOT: Record<PresenceKind, string> = {
  agent: 'bg-accent animate-pulse motion-reduce:animate-none',
  editor: 'bg-success-solid',
  active: 'bg-success-solid',
  submitted: 'bg-accent',
  idle: 'bg-border-strong',
  'not-started': 'bg-border-strong',
};

export function BoardTile({
  participant: p,
  now,
  large,
  livePreviews,
  onOpen,
}: {
  participant: AdminParticipant;
  now: number;
  large: boolean;
  livePreviews: boolean;
  onOpen: (participantId: string) => void;
}) {
  const project = currentProject(p);
  const presence = presenceOf(p, now);
  const usage = usageOf(p.usage);
  const previewUrl = project?.devServer?.running ? project.devServer.previewUrl : null;
  const live = Boolean(previewUrl) && livePreviews;
  const removed = p.status === 'removed';
  const prompt = excerpt(project?.lastPrompt, large ? 150 : 90);

  return (
    <article
      className={cn(
        'group relative flex h-full flex-col overflow-hidden rounded-xl border border-border bg-surface transition-[border-color,box-shadow]',
        'hover:border-border-strong hover:shadow-sm focus-within:border-accent',
        removed && 'opacity-70',
      )}
    >
      <div className="relative aspect-[16/10] border-b border-border bg-elevated">
        {live && previewUrl ? (
          <LiveFrame url={previewUrl} title={`${p.name}: ${project?.name ?? 'project'}`} />
        ) : (
          <Thumbnail project={project} quiet={project ? 'No preview yet' : 'No project yet'} />
        )}
        <div className="pointer-events-none absolute inset-x-2 top-2 flex items-start justify-between gap-2">
          {live ? (
            <Badge tone="success" className="shadow-sm">
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-success-solid" />
              Live
            </Badge>
          ) : previewUrl ? (
            <Badge className="shadow-sm">Dev server up</Badge>
          ) : (
            <span />
          )}
          {removed ? (
            <Badge tone="danger" className="shadow-sm">Removed</Badge>
          ) : p.submission ? (
            <Badge tone="accent" className="shadow-sm">Submitted</Badge>
          ) : null}
        </div>
      </div>

      <div className={cn('flex min-w-0 flex-1 flex-col', large ? 'gap-2 p-4' : 'gap-1.5 p-3')}>
        <div className="flex items-center gap-2.5">
          <Avatar name={p.name ?? ''} imageUrl={p.imageUrl} size={large ? 32 : 26} />
          <div className="min-w-0 flex-1">
            <h3 className={cn('truncate font-semibold text-fg', large ? 'text-[15px]' : 'text-sm')}>{p.name || 'Contestant'}</h3>
            <p className="flex items-center gap-1.5 text-xs text-muted">
              <span aria-hidden className={cn('h-1.5 w-1.5 shrink-0 rounded-full', DOT[presence.kind])} />
              <span className="truncate">{presence.label}</span>
            </p>
          </div>
        </div>

        {project ? (
          <>
            <p className="truncate text-xs text-muted">
              <span className="text-subtle">Project </span>
              <span className="font-medium text-fg">{project.name}</span>
              {(p.projects?.length ?? 0) > 1 && <span className="text-subtle"> · {p.projects.length} in all</span>}
            </p>
            {prompt ? (
              <p className={cn('break-words text-xs leading-relaxed text-muted', large ? 'line-clamp-3' : 'line-clamp-2')}>“{prompt}”</p>
            ) : (
              <p className="text-xs text-subtle">No prompt yet.</p>
            )}
          </>
        ) : (
          <p className="text-xs text-subtle">Joined, no project yet.</p>
        )}

        <p className="mt-auto flex flex-wrap items-baseline gap-x-2 border-t border-border pt-2 text-xs tabular-nums text-muted">
          <span>
            <span className="font-medium text-fg">{fmtMicros(usage.billedMicros)}</span> billed
          </span>
          {usage.planMicros > 0 && <span>· {fmtMicros(usage.planMicros)} covered by plan</span>}
        </p>
      </div>

      {/* The whole tile is one button, laid over the content so the preview never takes the click. */}
      <button
        type="button"
        onClick={() => onOpen(p.id)}
        aria-label={`Look at ${p.name || 'this contestant'}: ${presence.label}`}
        className="absolute inset-0 z-10 cursor-pointer rounded-xl outline-none focus-visible:ring-3 focus-visible:ring-accent/40"
      />
    </article>
  );
}
