'use client';

/** Pieces several scenes share: the brand corner, name chips, counters, the announcement. */
import { useEffect, useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Check, Megaphone } from 'lucide-react';
import { BrandMark } from '@/components/site/SiteHeader';
import { cn } from '@/lib/utils';
import { useTween } from './hooks';

/** A length in stage units (see stage.css), with an optional floor in px for small windows. */
export function u(n: number, minPx = 0): string {
  return minPx > 0 ? `max(${minPx}px, calc(var(--u) * ${n}))` : `calc(var(--u) * ${n})`;
}

/** Botflow's mark, with the hackathon's name beside it on the scenes where the name isn't the hero. */
export function StageBrand({ name }: { name?: string | null }) {
  return (
    <div className="stg-brand pointer-events-none absolute z-10 flex items-center" style={{ top: u(2.2, 14), left: u(2.6, 16), gap: u(1.1, 8) }}>
      <BrandMark className="stg-brand-mark" />
      {name ? (
        <>
          <span className="stg-brand-rule" />
          <span className="stg-brand-name truncate">{name}</span>
        </>
      ) : null}
    </div>
  );
}

export function Count({ value, animate }: { value: number; animate: boolean }) {
  const shown = useTween(value, animate);
  return <span className="tabular-nums">{shown.toLocaleString('en-US')}</span>;
}

export interface ChipPerson {
  id: string;
  name: string;
}

/**
 * Names that pop in as people arrive. Newest first, so a new name always
 * lands where the room is looking; past `max`, the rest fold into a count.
 */
export function NameChips({
  people,
  max,
  checked = false,
  animate,
  className,
}: {
  people: ChipPerson[];
  max: number;
  checked?: boolean;
  animate: boolean;
  className?: string;
}) {
  const shown = people.slice(0, max);
  const more = people.length - shown.length;
  return (
    <div className={cn('stg-chips', className)}>
      <AnimatePresence initial={false}>
        {shown.map((person) => (
          <motion.span
            key={person.id}
            layout={animate ? 'position' : false}
            initial={animate ? { opacity: 0, scale: 0.55, y: 14 } : { opacity: 0 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.8 }}
            transition={animate ? { type: 'spring', stiffness: 420, damping: 26, mass: 0.8 } : { duration: 0.2 }}
            className="stg-chip"
          >
            {checked ? <Check className="stg-chip-check" aria-hidden="true" strokeWidth={3} /> : null}
            <span className="truncate">{person.name}</span>
          </motion.span>
        ))}
      </AnimatePresence>
      {more > 0 ? <span className="stg-chip stg-chip-more">+{more} more</span> : null}
    </div>
  );
}

/** The organizer's current announcement, as a banner across the top. */
export function Announcement({ announcement, animate }: { announcement: { id: string; text: string } | null; animate: boolean }) {
  return (
    <div className="stg-announce-wrap">
      <AnimatePresence>
        {announcement ? (
          <motion.div
            key={announcement.id}
            role="status"
            initial={animate ? { opacity: 0, y: -24, scale: 0.97 } : { opacity: 0 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={animate ? { opacity: 0, y: -16 } : { opacity: 0 }}
            transition={{ duration: 0.5, ease: [0.22, 1, 0.36, 1] }}
            className="stg-announce"
          >
            <Megaphone className="stg-announce-icon" aria-hidden="true" />
            <span className="stg-announce-text">{announcement.text}</span>
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

/** A calm centred message for the in-between states (nothing to show yet). */
export function Quiet({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex h-full flex-col items-center justify-center text-center" style={{ padding: u(6, 24), gap: u(1.4, 10) }}>
      <h2 className="stg-title" style={{ fontSize: u(5.4, 30) }}>
        {title}
      </h2>
      {children ? (
        <p className="stg-dim" style={{ fontSize: u(2, 15), maxWidth: u(60, 280) }}>
          {children}
        </p>
      ) : null}
    </div>
  );
}

/** A value that is false on the server and the first client render, then true. */
export function useMounted(): boolean {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}
