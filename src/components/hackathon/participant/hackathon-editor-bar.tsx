'use client';

import Link from 'next/link';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Megaphone, TriangleAlert, Trophy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog } from '@/components/ui/dialog';
import { useToast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';
import { formatCountdown } from '@/lib/hackathon/shared';
import { useHackathon, useHackathonClock } from '../use-hackathon';
import { HackathonSubmitDialog } from './hackathon-submit-dialog';
import {
  URGENCY_BAR,
  announcementSeen,
  announcementTime,
  clockUrgency,
  markAnnouncementSeen,
  useClockAnnouncement,
  useSubmitPrompt,
} from './shared';

/**
 * The editors size themselves to the screen minus this (see the
 * `data-fills-screen` roots), so the strip sits above the editor instead of
 * over its top bar. Unset whenever the strip is not shown.
 */
const HEIGHT_VAR = '--hackathon-bar-height';

/**
 * The hackathon's clock inside the editor, where contestants spend the event:
 * one slim strip above the workspace with the time left, the organizer's
 * latest announcement and the way to submit. Renders nothing for anyone who
 * is not in a hackathon that is running or just over.
 */
export function HackathonEditorBar({ projectId }: { projectId: string }) {
  const hackathon = useHackathon(projectId);
  const clock = useHackathonClock(hackathon);
  const { state } = hackathon;
  const event = state.hackathon;
  const competing = Boolean(event) && state.me?.status === 'active';
  const status = clock?.status ?? null;
  const visible = competing && (status === 'live' || status === 'paused' || status === 'ended');

  const [submitOpen, setSubmitOpen] = useSubmitPrompt(state, competing ? clock : null);
  const [announcementOpen, setAnnouncementOpen] = useState(false);
  const [unread, setUnread] = useState(false);
  const spoken = useClockAnnouncement(competing ? clock : null);
  const { toast } = useToast();

  const eventId = event?.id ?? null;
  const announcement = event?.announcement ?? null;
  const announcementId = announcement?.id ?? null;
  const announcementText = announcement?.text ?? '';
  useEffect(() => {
    if (!competing || !eventId || !announcementId) return;
    if (announcementSeen(eventId, announcementId)) return;
    markAnnouncementSeen(eventId, announcementId);
    toast({ title: 'From the organizer', description: announcementText });
    setUnread(true);
  }, [competing, eventId, announcementId, announcementText, toast]);

  const barRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!visible || !bar) return;
    const root = document.documentElement;
    const publish = () => root.style.setProperty(HEIGHT_VAR, `${bar.getBoundingClientRect().height}px`);
    publish();
    // Text zoom can make the strip taller than its nominal height.
    const observer = new ResizeObserver(publish);
    observer.observe(bar);
    return () => {
      observer.disconnect();
      root.style.removeProperty(HEIGHT_VAR);
    };
  }, [visible]);

  // The list of the contestant's own projects answers the same question, and
  // it is right even when the first answer was asked before the editor said
  // which project is open.
  const inHackathon = state.projectInHackathon || state.projects.some((p) => p.id === projectId);
  const outsider = hackathon.loaded && !inHackathon;
  const submitted = Boolean(state.me?.submittedProjectId);
  const urgency = clock ? clockUrgency(clock) : 'over';

  return (
    <>
      {visible && event && clock && (
        <div
          ref={barRef}
          role="region"
          aria-label="Hackathon"
          className="relative flex h-9 items-center gap-2 border-b border-border bg-bg px-2 text-xs text-fg md:gap-3 md:px-3 md:text-[13px]"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 md:gap-3">
            <Link
              href="/hackathon"
              title="Open the hackathon page"
              className="tap-44 flex min-w-0 items-center gap-1.5 rounded-md font-medium outline-none transition-colors hover:text-accent focus-visible:ring-3 focus-visible:ring-accent/25"
            >
              <Trophy aria-hidden="true" className="size-3.5 shrink-0 text-accent" strokeWidth={1.75} />
              {/* A phone has room for the name or the note, and the note is the news. */}
              <span className={cn('truncate', outsider && 'max-md:sr-only')}>{event.name}</span>
            </Link>

            {outsider && (
              <span className="flex min-w-0 items-center gap-1 text-warning" title="Only projects created during the hackathon can be submitted.">
                <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="truncate">
                  <span className="max-md:hidden">This project isn&apos;t part of the hackathon</span>
                  <span className="md:hidden">Not a hackathon project</span>
                </span>
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5 md:gap-2.5">
            {announcement && (
              <button
                type="button"
                onClick={() => {
                  setUnread(false);
                  setAnnouncementOpen(true);
                }}
                aria-label={unread ? 'New announcement from the organizer' : 'Announcement from the organizer'}
                className={cn(
                  'tap-44 relative flex size-7 items-center justify-center rounded-md outline-none transition-colors hover:bg-elevated focus-visible:ring-3 focus-visible:ring-accent/25',
                  unread ? 'text-accent' : 'text-muted hover:text-fg',
                )}
              >
                <Megaphone aria-hidden="true" className="size-4" strokeWidth={1.75} />
                {unread && <span aria-hidden="true" className="absolute right-1 top-1 size-1.5 rounded-full bg-accent" />}
              </button>
            )}

            {status === 'ended' ? (
              <span className="font-medium text-danger">Time&apos;s up</span>
            ) : (
              <>
                {status === 'paused' && <span className="font-medium text-warning">Paused</span>}
                <span
                  role="timer"
                  aria-label="Time left"
                  className={cn(
                    'font-mono font-semibold tabular-nums',
                    urgency === 'danger' ? 'text-danger' : urgency === 'warning' ? 'text-warning' : urgency === 'paused' ? 'text-muted' : 'text-fg',
                  )}
                >
                  {formatCountdown(clock.remainingMs)}
                </span>
              </>
            )}

            <Button
              size="xs"
              // Quiet while there is still time to build; the main action once time is up.
              variant={submitted ? 'secondary' : status === 'ended' && !event.submissionsLocked ? 'default' : 'ghost'}
              onClick={() => setSubmitOpen(true)}
              aria-label={submitted ? 'Submitted. Review or change your submission' : undefined}
              className="tap-44 pointer-coarse:h-7 pointer-coarse:px-2.5 pointer-coarse:text-xs"
            >
              {submitted ? (
                <>
                  <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  Submitted
                </>
              ) : event.submissionsLocked ? (
                'Submissions closed'
              ) : (
                'Submit'
              )}
            </Button>
          </div>

          <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 overflow-hidden bg-soft">
            <div
              className={cn('h-full origin-left motion-safe:transition-transform motion-safe:duration-1000 motion-safe:ease-linear', URGENCY_BAR[urgency])}
              style={{ transform: `scaleX(${clock.progress})` }}
            />
          </div>

          <span role="status" className="sr-only">
            {spoken}
          </span>
        </div>
      )}

      <HackathonSubmitDialog
        open={submitOpen}
        onClose={() => setSubmitOpen(false)}
        hackathon={hackathon}
        currentProjectId={inHackathon ? projectId : null}
      />

      {announcement && (
        <Dialog
          open={announcementOpen}
          onClose={() => setAnnouncementOpen(false)}
          size="sm"
          title="From the organizer"
          description={announcementTime(announcement.at, state.serverNow)}
        >
          <p className="whitespace-pre-wrap text-sm leading-relaxed text-fg [overflow-wrap:anywhere]">{announcement.text}</p>
        </Dialog>
      )}
    </>
  );
}
