'use client';

/** While the clock runs: the countdown, a few live numbers, and what people are up to. */
import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Pause } from 'lucide-react';
import type { AdminHackathon, AdminLiveResponse } from '@/lib/hackathon/admin-types';
import { formatCountdown, type HackathonClock } from '@/lib/hackathon/shared';
import { FINAL_COUNT_SECONDS, splitDuration, type Heat, type TickerItem } from '../model';
import { Announcement, Count, u } from '../parts';

/** The countdown in fixed cells, so the digits never shuffle sideways as they change. */
function Countdown({ text, pulse }: { text: string; pulse: boolean }) {
  return (
    <div className="stg-clock" data-long={text.length > 5 || undefined} data-pulse={pulse || undefined} role="timer" aria-label={`${text} remaining`}>
      {[...text].map((char, i) => (
        <span key={i} className={char === ':' ? 'stg-clock-sep' : 'stg-clock-digit'} aria-hidden="true">
          {char}
        </span>
      ))}
    </div>
  );
}

function Stat({ value, label, note, live, animate }: { value: number; label: string; note?: string; live?: boolean; animate: boolean }) {
  return (
    <div className="stg-stat">
      <div className="stg-stat-value">
        {live ? <span className="stg-stat-dot" data-on={value > 0 || undefined} aria-hidden="true" /> : null}
        <Count value={value} animate={animate} />
        {note ? <span className="stg-stat-note">{note}</span> : null}
      </div>
      <div className="stg-stat-label">{label}</div>
    </div>
  );
}

/**
 * One line at a time. Anything new plays first, oldest first, so a burst of
 * events reads in order; when the room is quiet it cycles the recent ones.
 */
function Ticker({ items, showPrompts, animate }: { items: TickerItem[]; showPrompts: boolean; animate: boolean }) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const seen = useRef(new Set<string>());
  const cycle = useRef(0);
  const [current, setCurrent] = useState<TickerItem | null>(null);

  useEffect(() => {
    const pick = () => {
      const recent = itemsRef.current.slice(0, 12);
      if (recent.length === 0) {
        setCurrent(null);
        return;
      }
      const fresh = recent.filter((item) => !seen.current.has(item.id));
      let next: TickerItem;
      if (fresh.length > 0) {
        next = fresh[fresh.length - 1];
      } else {
        cycle.current = (cycle.current + 1) % recent.length;
        next = recent[cycle.current];
      }
      if (seen.current.size > 600) seen.current = new Set(recent.map((item) => item.id));
      seen.current.add(next.id);
      setCurrent(next);
    };
    pick();
    const timer = setInterval(pick, 4200);
    return () => clearInterval(timer);
  }, []);

  return (
    <div className="stg-ticker" aria-live="off">
      <AnimatePresence mode="wait" initial={false}>
        {current ? (
          <motion.p
            key={current.id}
            initial={animate ? { opacity: 0, y: 18 } : { opacity: 0 }}
            animate={{ opacity: 1, y: 0 }}
            exit={animate ? { opacity: 0, y: -18 } : { opacity: 0 }}
            transition={{ duration: 0.45, ease: [0.22, 1, 0.36, 1] }}
            className="stg-ticker-line"
          >
            {current.who ? <strong className="stg-ticker-who">{current.who}</strong> : null}
            <span>{current.text}</span>
            {showPrompts && current.prompt ? <q className="stg-ticker-prompt">{current.prompt}</q> : null}
          </motion.p>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

export function LiveScene({
  hackathon,
  clock,
  read,
  totals,
  prompts,
  ticker,
  showPrompts,
  heat,
  animate,
}: {
  hackathon: AdminHackathon;
  clock: HackathonClock;
  /** The clock this instant, for the progress bar. */
  read: () => HackathonClock | null;
  totals: AdminLiveResponse['totals'];
  /** How many prompts are in the recent feed. */
  prompts: number;
  ticker: TickerItem[];
  showPrompts: boolean;
  heat: Heat;
  animate: boolean;
}) {
  const fill = useRef<HTMLDivElement>(null);
  const paused = clock.status === 'paused';
  const seconds = Math.ceil(clock.remainingMs / 1000);
  const counting = clock.running && seconds > 0 && seconds <= FINAL_COUNT_SECONDS;
  const label = clock.running
    ? heat === 'hot'
      ? 'Last minute'
      : heat === 'warm'
        ? 'Final stretch'
        : 'Time remaining'
    : clock.status === 'draft' || clock.status === 'open'
      ? 'The clock starts soon'
      : "Time's up";

  useEffect(() => {
    let frame = 0;
    const draw = () => {
      const now = read();
      if (now && fill.current) fill.current.style.transform = `scaleX(${now.progress.toFixed(5)})`;
      frame = requestAnimationFrame(draw);
    };
    frame = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(frame);
  }, [read]);

  return (
    <div className="stg-live flex h-full flex-col items-center" data-paused={paused || undefined} data-announce={hackathon.announcement ? true : undefined}>
      <Announcement announcement={hackathon.announcement} animate={animate} />

      <div className="stg-live-body flex min-h-0 w-full flex-1 flex-col items-center justify-center" data-counting={counting || undefined}>
        {paused ? (
          <p className="stg-paused">
            <Pause className="stg-paused-icon" aria-hidden="true" fill="currentColor" />
            Paused
          </p>
        ) : (
          <p className="stg-label">{label}</p>
        )}

        {/* Re-keyed each second in the last minute so the pulse restarts on the beat. */}
        <Countdown key={heat === 'hot' && animate ? seconds : 'steady'} text={formatCountdown(clock.remainingMs)} pulse={heat === 'hot' && animate} />

        <div className="stg-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clock.progress * 100)} aria-label="Build window">
          <div className="stg-progress-track">
            <div ref={fill} className="stg-progress-fill" style={{ transform: `scaleX(${clock.progress})` }} />
          </div>
          <div className="stg-progress-ends">
            <span>Start</span>
            <span>{splitDuration(clock.totalMs)}</span>
          </div>
        </div>

        <div className="stg-stats" style={{ marginTop: u(2.6, 16) }}>
          <Stat value={totals.online} note={`of ${totals.participants}`} label="Contestants online" animate={animate} />
          <Stat value={totals.projects} label="Projects started" animate={animate} />
          <Stat value={totals.agentsRunning} label="Agents working now" live animate={animate} />
          <Stat value={prompts} label="Recent prompts" animate={animate} />
        </div>
      </div>

      <Ticker items={ticker} showPrompts={showPrompts} animate={animate} />

      <AnimatePresence>
        {counting ? (
          <motion.div
            key="final"
            className="stg-final"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
            aria-hidden="true"
          >
            <AnimatePresence initial={false}>
              <motion.span
                key={seconds}
                className="stg-final-n"
                initial={animate ? { opacity: 0, scale: 1.5 } : { opacity: 0 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={animate ? { opacity: 0, scale: 0.72 } : { opacity: 0 }}
                transition={{ duration: 0.42, ease: [0.16, 1, 0.3, 1] }}
              >
                {seconds}
              </motion.span>
            </AnimatePresence>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}
