'use client';

/**
 * The browser's view of hackathons: one shared poll of GET /api/hackathon per
 * page, however many components read it (the navbar tab, the editor's
 * countdown, the model picker). Polling every few seconds while the user is
 * in a hackathon is what makes the admin's changes (a model switched on, time
 * added, an announcement) show up live; otherwise it checks once a minute,
 * just to notice a hackathon starting.
 */
import { useEffect, useSyncExternalStore } from 'react';
import {
  EMPTY_HACKATHON_STATE,
  hackathonClock,
  type HackathonClock,
  type HackathonStateResponse,
} from '@/lib/hackathon/shared';

const ACTIVE_MS = 5_000;
const IDLE_MS = 60_000;

interface Snapshot {
  state: HackathonStateResponse;
  /** False until the first answer arrives. */
  loaded: boolean;
  /** Server time minus this browser's, so a wrong local clock still counts down right. */
  clockOffset: number;
}

const EMPTY: Snapshot = { state: EMPTY_HACKATHON_STATE, loaded: false, clockOffset: 0 };

class HackathonStore {
  private snapshot: Snapshot = EMPTY;
  private listeners = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<void> | null = null;
  /** Asked for again while a request was in flight: go once more when it lands. */
  private stale = false;
  /** The last answer was "not signed in": nothing to poll for until asked again. */
  private signedOut = false;
  /** The project the page is about, counted per component that named it (the
   *  editor's bar and its agent panel both do, and remount independently). */
  private projects = new Map<string, number>();

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.start();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.stop();
    };
  };

  getSnapshot = () => this.snapshot;
  getServerSnapshot = () => EMPTY;

  /** A component on a project's page starts reading; returns its release. */
  retainProject(projectId: string): () => void {
    const before = this.projects.get(projectId) ?? 0;
    this.projects.set(projectId, before + 1);
    if (before === 0 && this.listeners.size > 0) void this.refresh();
    return () => {
      const left = (this.projects.get(projectId) ?? 1) - 1;
      if (left <= 0) this.projects.delete(projectId);
      else this.projects.set(projectId, left);
    };
  }

  refresh = (): Promise<void> => {
    if (this.inFlight) {
      this.stale = true;
      return this.inFlight;
    }
    this.inFlight = this.load().finally(() => {
      this.inFlight = null;
      if (this.stale) {
        this.stale = false;
        void this.refresh();
      } else this.schedule();
    });
    return this.inFlight;
  };

  private async load() {
    try {
      const projectId = this.projects.keys().next().value as string | undefined;
      const query = projectId ? `?projectId=${encodeURIComponent(projectId)}` : '';
      const res = await fetch(`/api/hackathon${query}`, { cache: 'no-store' });
      this.signedOut = res.status === 401;
      if (!res.ok) return; // signed out, rate limited: keep what we have
      const state = (await res.json()) as HackathonStateResponse;
      this.snapshot = { state, loaded: true, clockOffset: state.serverNow ? state.serverNow - Date.now() : 0 };
      this.listeners.forEach((l) => l());
    } catch {
      // Offline: the next tick tries again.
    }
  }

  private schedule() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.listeners.size === 0 || this.signedOut || document.visibilityState === 'hidden') return;
    const base = this.snapshot.state.hackathon ? ACTIVE_MS : IDLE_MS;
    this.timer = setTimeout(() => void this.refresh(), base * (0.9 + Math.random() * 0.2));
  }

  private onVisible = () => {
    if (document.visibilityState === 'visible') void this.refresh();
  };

  private start() {
    document.addEventListener('visibilitychange', this.onVisible);
    void this.refresh();
  }

  private stop() {
    document.removeEventListener('visibilitychange', this.onVisible);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

const store = new HackathonStore();

export interface UseHackathon extends Snapshot {
  /** Ask again now (after joining, submitting, picking a model). */
  refresh: () => Promise<void>;
}

/**
 * Hackathon state for this user. Pass the project id in the editor so the
 * answer also says whether that project belongs to the hackathon.
 */
export function useHackathon(projectId?: string | null): UseHackathon {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useEffect(() => {
    if (!projectId) return;
    return store.retainProject(projectId);
  }, [projectId]);
  return { ...snapshot, refresh: store.refresh };
}

/** A clock that re-renders every `intervalMs` (the countdown's heartbeat). */
export function useNow(intervalMs = 1_000, enabled = true): number {
  const subscribe = (onTick: () => void) => {
    if (!enabled) return () => {};
    const id = setInterval(onTick, intervalMs);
    return () => clearInterval(id);
  };
  return useSyncExternalStore(
    subscribe,
    () => Math.floor(Date.now() / intervalMs) * intervalMs,
    () => 0,
  );
}

/** The hackathon's clock as of now, corrected for this browser's clock. Null when not in one. */
export function useHackathonClock(hackathon: UseHackathon): HackathonClock | null {
  const h = hackathon.state.hackathon;
  const now = useNow(1_000, Boolean(h));
  if (!h) return null;
  return hackathonClock(h, now + hackathon.clockOffset);
}
