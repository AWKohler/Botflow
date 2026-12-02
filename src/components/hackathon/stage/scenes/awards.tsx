'use client';

/**
 * The ceremony. Each award goes title → suspense → reveal; the winner's name
 * is not in the page until the reveal, so nothing can leak it early.
 */
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Trophy } from 'lucide-react';
import type { AdminProject } from '@/lib/hackathon/admin-types';
import { fitSize, type AwardEntry, type AwardStep } from '../model';
import { Quiet, u } from '../parts';

export const SUSPENSE_SECONDS = 4.6;

const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1];

/** Names flicking past, slowing down, the way a drum roll tightens. */
function Shuffle({ names, animate }: { names: string[]; animate: boolean }) {
  const [name, setName] = useState('');
  const pool = useRef(names);
  pool.current = names;

  useEffect(() => {
    if (!animate || pool.current.length < 2) return;
    let timer: ReturnType<typeof setTimeout>;
    let delay = 60;
    let last = -1;
    const spin = () => {
      const list = pool.current;
      let i = Math.floor(Math.random() * list.length);
      if (i === last) i = (i + 1) % list.length;
      last = i;
      setName(list[i]);
      delay = Math.min(delay * 1.07, 360);
      timer = setTimeout(spin, delay);
    };
    spin();
    return () => clearTimeout(timer);
  }, [animate]);

  if (!animate || names.length < 2) {
    return (
      <p className="stg-shuffle stg-shuffle-dots" aria-hidden="true">
        <span />
        <span />
        <span />
      </p>
    );
  }
  return (
    <p className="stg-shuffle" aria-hidden="true">
      {name}
    </p>
  );
}

/** The winning project: its thumbnail, or the app itself when it is running and there is no picture. */
function WinnerPreview({ project, winner }: { project: AdminProject; winner: string }) {
  const liveUrl = project.devServer.running ? project.devServer.previewUrl : null;
  if (!project.thumbnailUrl && !liveUrl) return null;
  return (
    <div className="stg-winner-card">
      {project.thumbnailUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={project.thumbnailUrl} alt={`${project.name} by ${winner}`} className="stg-winner-shot" />
      ) : liveUrl ? (
        <iframe
          src={liveUrl}
          title={`${project.name} by ${winner}`}
          sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-modals"
          referrerPolicy="no-referrer"
          tabIndex={-1}
          className="stg-winner-live"
        />
      ) : null}
    </div>
  );
}

function Reveal({ award, animate }: { award: AwardEntry; animate: boolean }) {
  const [showProject, setShowProject] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setShowProject(true), animate ? 2600 : 600);
    return () => clearTimeout(timer);
  }, [animate]);

  return (
    <div className="stg-reveal flex h-full flex-col items-center justify-center text-center">
      <motion.p
        layout={animate ? 'position' : false}
        className="stg-award-kicker"
        initial={{ opacity: 0, y: animate ? 10 : 0 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.5, ease: EASE }}
      >
        <Trophy aria-hidden="true" />
        {award.title}
      </motion.p>

      <motion.h1
        layout={animate ? 'position' : false}
        className="stg-winner stg-clamp-2"
        style={{ fontSize: fitSize(award.winnerName, 10.5, 88, 4) }}
        initial={animate ? { opacity: 0, scale: 0.55 } : { opacity: 0 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.9, ease: EASE }}
      >
        {award.winnerName}
      </motion.h1>

      {award.projectName ? (
        <motion.p
          layout={animate ? 'position' : false}
          className="stg-winner-project truncate"
          initial={{ opacity: 0, y: animate ? 14 : 0 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: animate ? 0.5 : 0, ease: EASE }}
        >
          {award.projectName}
        </motion.p>
      ) : null}

      <AnimatePresence>
        {showProject && award.project ? (
          <motion.div
            key="project"
            layout={animate ? 'position' : false}
            initial={animate ? { opacity: 0, y: 40, scale: 0.94 } : { opacity: 0 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ duration: 0.8, ease: EASE }}
            style={{ marginTop: u(2.4, 14) }}
          >
            <WinnerPreview project={award.project} winner={award.winnerName} />
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function Recap({ awards, animate }: { awards: AwardEntry[]; animate: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center text-center" style={{ padding: u(5, 20) }}>
      <p className="stg-label">The results</p>
      <h1 className="stg-title stg-shadowed" style={{ fontSize: u(6, 30), marginTop: u(0.6, 6) }}>
        Congratulations
      </h1>
      <ul className="stg-recap" style={{ marginTop: u(3, 18) }}>
        {awards.map((award, i) => (
          <motion.li
            key={award.id}
            className="stg-recap-row"
            initial={{ opacity: 0, y: animate ? 16 : 0 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, delay: animate ? 0.15 + i * 0.12 : 0, ease: EASE }}
          >
            <span className="stg-recap-award truncate">{award.title}</span>
            <span className="stg-recap-name truncate">{award.winnerName}</span>
            <span className="stg-recap-project truncate">{award.projectName ?? ''}</span>
          </motion.li>
        ))}
      </ul>
    </div>
  );
}

export function AwardsScene({
  awards,
  step,
  replay,
  shuffleNames,
  revealedIds,
  onSuspenseDone,
  animate,
}: {
  /** In ceremony order (see ceremonyOrder). */
  awards: AwardEntry[];
  step: AwardStep;
  /** Bumped by the organizer's replay key; restarts the current beat. */
  replay: number;
  /** Names to flick through during the suspense. */
  shuffleNames: string[];
  /** Awards whose winner the room has already seen (for the recap). */
  revealedIds: ReadonlySet<string>;
  onSuspenseDone: () => void;
  animate: boolean;
}) {
  const done = useRef(onSuspenseDone);
  done.current = onSuspenseDone;
  const award = awards[step.index] ?? null;
  const awardId = award?.id ?? null;

  // The drum roll ends on its own; pressing next ends it sooner.
  useEffect(() => {
    if (step.phase !== 'suspense' || !awardId) return;
    const timer = setTimeout(() => done.current(), (animate ? SUSPENSE_SECONDS : 1.2) * 1000);
    return () => clearTimeout(timer);
  }, [step.phase, awardId, replay, animate]);

  if (awards.length === 0) {
    return <Quiet title="Results coming up">The judges are making their final decisions.</Quiet>;
  }

  if (!award) {
    const seen = awards.filter((a) => a.revealed || revealedIds.has(a.id));
    return seen.length > 0 ? <Recap awards={seen} animate={animate} /> : <Quiet title="Results coming up" />;
  }

  const key = `${award.id}:${step.phase}:${step.phase === 'title' ? 0 : replay}`;
  return (
    <div className="stg-awards h-full">
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={key}
          className="h-full"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: step.phase === 'reveal' ? 0.12 : 0.35 }}
        >
          {step.phase === 'title' ? (
            <div className="flex h-full flex-col items-center justify-center text-center" style={{ padding: u(6, 20) }}>
              <p className="stg-label">
                {awards.length > 1 ? `Award ${step.index + 1} of ${awards.length}` : 'The award'}
              </p>
              <motion.h1
                className="stg-award-title stg-clamp-2"
                style={{ fontSize: fitSize(award.title, 9, 86, 4) }}
                initial={animate ? { opacity: 0, y: 30, letterSpacing: '0.02em' } : { opacity: 0 }}
                animate={{ opacity: 1, y: 0, letterSpacing: '-0.04em' }}
                transition={{ duration: 0.9, ease: EASE }}
              >
                {award.title}
              </motion.h1>
            </div>
          ) : step.phase === 'suspense' ? (
            <div className="stg-suspense flex h-full flex-col items-center justify-center text-center" style={{ padding: u(6, 20) }}>
              <p className="stg-award-kicker">
                <Trophy aria-hidden="true" />
                {award.title}
              </p>
              <p className="stg-dim" style={{ fontSize: u(2.6, 17), marginTop: u(1.4, 10) }}>
                And the award goes to
              </p>
              <Shuffle names={shuffleNames} animate={animate} />
            </div>
          ) : (
            <Reveal award={award} animate={animate} />
          )}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}
