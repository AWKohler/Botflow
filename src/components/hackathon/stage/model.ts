/**
 * What the stage shows, worked out from the admin API's answers. Pure
 * functions, so the scenes stay about layout and motion.
 *
 * The stage is a public display: nothing here reads money, usage or emails.
 */
import type { HackathonAward } from '@/db/schema';
import type {
  AdminEvent,
  AdminJudgingResponse,
  AdminLiveResponse,
  AdminParticipant,
  AdminProject,
} from '@/lib/hackathon/admin-types';
import type { HackathonStatus } from '@/lib/hackathon/shared';

export const SCENES = ['lobby', 'live', 'ended', 'showcase', 'awards'] as const;
export type SceneId = (typeof SCENES)[number];

export const SCENE_LABEL: Record<SceneId, string> = {
  lobby: 'Lobby',
  live: 'Live',
  ended: "Time's up",
  showcase: 'Showcase',
  awards: 'Awards',
};

export function sceneForStatus(status: HackathonStatus): SceneId {
  switch (status) {
    case 'draft':
    case 'open':
      return 'lobby';
    case 'live':
    case 'paused':
      return 'live';
    case 'ended':
      return 'ended';
    case 'judging':
      return 'showcase';
    case 'complete':
      return 'awards';
  }
}

/** The palette shift of the final stretch. */
export type Heat = 'cool' | 'warm' | 'hot';

export const FINAL_STRETCH_MS = 5 * 60_000;
export const LAST_MINUTE_MS = 60_000;
export const FINAL_COUNT_SECONDS = 10;

export function heatFor(running: boolean, remainingMs: number): Heat {
  if (!running) return 'cool';
  if (remainingMs <= LAST_MINUTE_MS) return 'hot';
  if (remainingMs <= FINAL_STRETCH_MS) return 'warm';
  return 'cool';
}

/* -------------------------------- contestants ------------------------------- */

export function activeContestants(live: AdminLiveResponse): AdminParticipant[] {
  return live.participants.filter((p) => p.status === 'active').sort((a, b) => a.joinedAt - b.joinedAt);
}

/** One submission as the showcase presents it. */
export interface Slide {
  participantId: string;
  name: string;
  note: string | null;
  project: AdminProject;
  /** 1-based place in the judging order, with the score behind it. */
  rank: number | null;
  total: number | null;
  maxTotal: number | null;
  scored: boolean;
}

/**
 * Submissions in judging order. Falls back to the live board (in the order
 * they were submitted) while the judging data hasn't arrived.
 */
export function slidesFrom(live: AdminLiveResponse | null, judging: AdminJudgingResponse | null): Slide[] {
  if (judging) {
    return judging.submissions.map((s, i) => ({
      participantId: s.participantId,
      name: s.name,
      note: s.note,
      project: s.project,
      rank: i + 1,
      total: s.total,
      maxTotal: s.maxTotal,
      scored: Object.values(s.scores).some((byJudge) => Object.keys(byJudge).length > 0),
    }));
  }
  if (!live) return [];
  const out: (Slide & { at: number })[] = [];
  for (const p of activeContestants(live)) {
    const project = p.submission ? p.projects.find((x) => x.id === p.submission?.projectId) : undefined;
    if (!p.submission || !project) continue;
    out.push({
      participantId: p.id,
      name: p.name,
      note: p.submission.note,
      project,
      rank: null,
      total: null,
      maxTotal: null,
      scored: false,
      at: p.submission.submittedAt ?? 0,
    });
  }
  return out.sort((a, b) => a.at - b.at);
}

/**
 * Keep the order the audience has already seen: scores coming in mid-show
 * re-rank the API's list, and a slide must not change under the presenter.
 */
export function stableOrder(previous: readonly string[], current: readonly string[]): string[] {
  const now = new Set(current);
  const kept = previous.filter((id) => now.has(id));
  const seen = new Set(kept);
  return [...kept, ...current.filter((id) => !seen.has(id))];
}

/* ---------------------------------- awards --------------------------------- */

export interface AwardEntry {
  id: string;
  title: string;
  winnerName: string;
  projectName: string | null;
  project: AdminProject | null;
  participantId: string;
  revealed: boolean;
}

/**
 * The ceremony's running order: every award with a winner, in the order they
 * were set up, except that the first one (the main prize) is announced last.
 */
export function ceremonyOrder(awards: readonly HackathonAward[], live: AdminLiveResponse): AwardEntry[] {
  const byId = new Map(live.participants.map((p) => [p.id, p]));
  const entries: AwardEntry[] = [];
  for (const award of awards) {
    if (!award.participantId) continue;
    const winner = byId.get(award.participantId);
    if (!winner) continue;
    const project = winner.submission
      ? (winner.projects.find((p) => p.id === winner.submission?.projectId) ?? null)
      : null;
    entries.push({
      id: award.id,
      title: award.title,
      winnerName: winner.name,
      projectName: project?.name ?? null,
      project,
      participantId: winner.id,
      revealed: Boolean(award.revealedAt),
    });
  }
  const first = awards[0];
  if (entries.length > 1 && first && entries[0].id === first.id) {
    const [main, ...rest] = entries;
    return [...rest, main];
  }
  return entries;
}

export type AwardPhase = 'title' | 'suspense' | 'reveal';

/** Where the ceremony is: `index === awards.length` is the closing recap. */
export interface AwardStep {
  index: number;
  phase: AwardPhase;
}

export function nextAwardStep(step: AwardStep, count: number): AwardStep {
  if (step.index >= count) return step;
  if (step.phase === 'title') return { index: step.index, phase: 'suspense' };
  if (step.phase === 'suspense') return { index: step.index, phase: 'reveal' };
  return { index: step.index + 1, phase: 'title' };
}

export function previousAwardStep(step: AwardStep, count: number): AwardStep {
  if (step.index >= count) return count > 0 ? { index: count - 1, phase: 'reveal' } : step;
  if (step.phase !== 'title') return { index: step.index, phase: 'title' };
  if (step.index === 0) return step;
  return { index: step.index - 1, phase: 'reveal' };
}

/* ---------------------------------- ticker --------------------------------- */

export interface TickerItem {
  id: string;
  at: number;
  /** Who did it, shown emphasised; null for things the organizer did. */
  who: string | null;
  text: string;
  /** What they asked their agent for. Only shown when the organizer turns it on. */
  prompt: string | null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export function excerpt(text: string, max = 90): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** A feed event as a line for the room, or null for the ones that stay backstage. */
export function tickerItem(event: AdminEvent): TickerItem | null {
  const base = { id: event.id, at: event.at, prompt: null };
  const who = event.who;
  switch (event.type) {
    case 'joined':
      return who ? { ...base, who, text: 'joined the hackathon' } : null;
    case 'project_created': {
      if (!who) return null;
      const name = str(event.data.name);
      return { ...base, who, text: name ? `started a project: ${name}` : 'started a project' };
    }
    case 'turn_started': {
      if (!who) return null;
      const project = str(event.data.projectName);
      const prompt = str(event.data.prompt);
      return {
        ...base,
        who,
        text: project ? `has an agent building ${project}` : 'has an agent building',
        prompt: prompt ? excerpt(prompt) : null,
      };
    }
    case 'submitted': {
      if (!who) return null;
      const name = str(event.data.name);
      return { ...base, who, text: name ? `submitted ${name}` : 'submitted a project' };
    }
    case 'model_changed': {
      const label = str(event.data.label);
      if (!label) return null;
      const change = event.data.change;
      if (change === 'on') return { ...base, who: null, text: `${label} is now in the model lineup` };
      if (change === 'swapped') return { ...base, who: null, text: `${label} was updated` };
      return null;
    }
    case 'status': {
      const status = event.data.status;
      const detail = str(event.data.detail);
      if (status === 'live' && !detail) return { ...base, who: null, text: 'The clock is running' };
      if (status === 'live' && detail === 'resumed') return { ...base, who: null, text: 'The clock is running again' };
      if ((status === 'live' || status === 'paused') && detail && /^[+-]\d+ min$/.test(detail)) {
        const minutes = Number.parseInt(detail, 10);
        const amount = `${Math.abs(minutes)} ${Math.abs(minutes) === 1 ? 'minute' : 'minutes'}`;
        return { ...base, who: null, text: minutes > 0 ? `${amount} added to the clock` : `${amount} taken off the clock` };
      }
      return null;
    }
    default:
      return null;
  }
}

/** Newest first, as the API sends them. */
export function tickerItems(events: readonly AdminEvent[]): TickerItem[] {
  const out: TickerItem[] = [];
  for (const event of events) {
    const item = tickerItem(event);
    if (item) out.push(item);
  }
  return out;
}

export function countPrompts(events: readonly AdminEvent[]): number {
  let n = 0;
  for (const event of events) if (event.type === 'turn_started') n += 1;
  return n;
}

/* --------------------------------- display --------------------------------- */

/**
 * A font size that lets `text` fill a line without overflowing it: the base
 * size, or less for a long name. All in stage units (see stage.css).
 */
export function fitSize(text: string, base: number, lineUnits: number, min: number): string {
  const perChar = lineUnits / Math.max(1, text.length) / 0.56;
  const size = Math.max(min, Math.min(base, perChar));
  return `calc(var(--u) * ${size.toFixed(2)})`;
}

export function splitDuration(totalMs: number): string {
  const minutes = Math.round(totalMs / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
