'use client';

/** The clock has stopped: contestants are choosing what to submit. */
import { motion } from 'framer-motion';
import type { AdminHackathon, AdminParticipant } from '@/lib/hackathon/admin-types';
import { Announcement, Count, NameChips, u } from '../parts';

export function EndedScene({
  hackathon,
  contestants,
  animate,
}: {
  hackathon: AdminHackathon;
  contestants: AdminParticipant[];
  animate: boolean;
}) {
  const submitted = contestants
    .filter((p) => p.submission)
    .sort((a, b) => (b.submission?.submittedAt ?? 0) - (a.submission?.submittedAt ?? 0))
    .map((p) => ({ id: p.id, name: p.name }));
  const total = contestants.length;
  const done = submitted.length;
  const locked = Boolean(hackathon.settings.submissionsLocked);
  const everyone = total > 0 && done === total;

  return (
    <div className="stg-ended flex h-full flex-col items-center justify-center text-center">
      <Announcement announcement={hackathon.announcement} animate={animate} />

      <motion.h1
        className="stg-timesup"
        initial={animate ? { opacity: 0, scale: 1.25, letterSpacing: '0.04em' } : { opacity: 0 }}
        animate={{ opacity: 1, scale: 1, letterSpacing: '-0.045em' }}
        transition={{ duration: 0.9, ease: [0.16, 1, 0.3, 1] }}
      >
        Time&rsquo;s up
      </motion.h1>
      <p className="stg-dim" style={{ fontSize: u(3, 18), marginTop: u(0.6, 6) }}>
        {locked ? 'Submissions are closed' : 'Choose the project you’re submitting'}
      </p>

      {total > 0 ? (
        <section className="flex w-full flex-col items-center" style={{ marginTop: u(4, 22) }} aria-label="Submissions">
          <p className="stg-tally">
            <strong className="stg-tally-n">
              <Count value={done} animate={animate} />
            </strong>
            <span className="stg-dim"> of {total} submitted</span>
          </p>
          <div className="stg-tally-track" aria-hidden="true">
            <div className="stg-tally-fill" data-full={everyone || undefined} style={{ transform: `scaleX(${done / total})` }} />
          </div>
          <NameChips people={submitted} max={24} checked animate={animate} className="stg-ended-chips" />
        </section>
      ) : null}
    </div>
  );
}
