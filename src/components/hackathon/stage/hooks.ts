'use client';

/** Small hooks the stage is built from: the clock, the idle pointer, media queries. */
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { hackathonClock, type ClockSource, type HackathonClock } from '@/lib/hackathon/shared';

/**
 * How far the server's clock is ahead of this computer's, from the
 * `serverNow` each poll carries. A response is always a little late, so every
 * sample reads low by its delay; the largest of the recent ones is closest.
 */
export function useServerOffset(serverNow: number | undefined): RefObject<number> {
  const offset = useRef(0);
  const samples = useRef<number[]>([]);
  useEffect(() => {
    if (!serverNow) return;
    const next = [...samples.current, serverNow - Date.now()].slice(-12);
    samples.current = next;
    offset.current = Math.max(...next);
  }, [serverNow]);
  return offset;
}

export interface StageClock {
  /** The clock as of the last second that ticked over; null until the hackathon has loaded. */
  clock: HackathonClock | null;
  /** The clock this instant, for things that move between seconds. */
  read: () => HackathonClock | null;
}

/**
 * The hackathon's clock, checked every frame but only re-rendering when the
 * second (or the status) changes, so the countdown ticks on the beat without
 * the whole stage rendering 60 times a second.
 */
export function useStageClock(source: ClockSource | null, offset: RefObject<number>): StageClock {
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [clock, setClock] = useState<HackathonClock | null>(null);

  const read = useCallback(() => {
    const current = sourceRef.current;
    return current ? hackathonClock(current, Date.now() + offset.current) : null;
  }, [offset]);

  useEffect(() => {
    let frame = 0;
    let lastKey = '';
    const tick = () => {
      const now = read();
      const key = now ? `${now.status}|${Math.ceil(now.remainingMs / 1000)}|${now.totalMs}` : '';
      if (key !== lastKey) {
        lastKey = key;
        setClock(now);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [read]);

  return { clock, read };
}

/** A CSS media query, false until mounted so the first render matches the server's. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(false);
  useEffect(() => {
    const list = window.matchMedia(query);
    const update = () => setMatches(list.matches);
    update();
    list.addEventListener('change', update);
    return () => list.removeEventListener('change', update);
  }, [query]);
  return matches;
}

export function usePrefersReducedMotion(): boolean {
  return useMediaQuery('(prefers-reduced-motion: reduce)');
}

/**
 * True for `delay` ms after the pointer last moved (or anything was tapped):
 * the stage shows its controls and cursor while this holds.
 */
export function usePointerActivity(delay = 3000): { active: boolean; poke: () => void; hold: (on: boolean) => void } {
  const [active, setActive] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);

  const arm = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!held.current) setActive(false);
    }, delay);
  }, [delay]);

  const poke = useCallback(() => {
    setActive(true);
    arm();
  }, [arm]);

  /** Keep the controls up while the pointer rests on them. */
  const hold = useCallback(
    (on: boolean) => {
      held.current = on;
      if (!on) arm();
    },
    [arm],
  );

  useEffect(() => {
    let lastX = -1;
    let lastY = -1;
    const onMove = (event: PointerEvent) => {
      // Entering fullscreen fires a move with no movement; ignore those.
      if (event.clientX === lastX && event.clientY === lastY) return;
      lastX = event.clientX;
      lastY = event.clientY;
      poke();
    };
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerdown', poke, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerdown', poke);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [poke]);

  return { active, poke, hold };
}

/** Whether the page is in fullscreen, and a toggle that never throws. */
export function useFullscreen(): { fullscreen: boolean; toggle: () => void } {
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(Boolean(document.fullscreenElement));
    update();
    document.addEventListener('fullscreenchange', update);
    return () => document.removeEventListener('fullscreenchange', update);
  }, []);
  const toggle = useCallback(() => {
    try {
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
      else void document.documentElement.requestFullscreen?.().catch(() => undefined);
    } catch {
      // Fullscreen is a nicety (and missing on some phones); the stage works without it.
    }
  }, []);
  return { fullscreen, toggle };
}

/** A number that glides to its new value instead of jumping. */
export function useTween(value: number, enabled: boolean, ms = 700): number {
  const [shown, setShown] = useState(value);
  const from = useRef(value);
  useEffect(() => {
    if (!enabled) {
      from.current = value;
      setShown(value);
      return;
    }
    const start = from.current;
    if (start === value) return;
    const t0 = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - t0) / ms);
      const eased = 1 - Math.pow(1 - p, 3);
      const next = Math.round(start + (value - start) * eased);
      from.current = next;
      setShown(next);
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, enabled, ms]);
  return shown;
}
