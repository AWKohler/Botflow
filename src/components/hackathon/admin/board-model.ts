/**
 * What the board says about a contestant: which of their projects to show,
 * the words for what they are doing, and how tiles are filtered and ordered.
 */
import type { AdminParticipant, AdminProject } from '@/lib/hackathon/admin-types';

/** Recent enough to count as "at it right now" (matches the server's idea of online). */
const JUST_NOW_MS = 90_000;

export function projectsOf(p: AdminParticipant): AdminProject[] {
  return p.projects ?? [];
}

/** The project to show: where an agent is working, else one with its dev server up, else the one touched last. */
export function currentProject(p: AdminParticipant): AdminProject | null {
  const projects = projectsOf(p);
  if (projects.length === 0) return null;
  const recent = (list: AdminProject[]) =>
    [...list].sort((a, b) => (b.lastActiveAt ?? b.createdAt ?? 0) - (a.lastActiveAt ?? a.createdAt ?? 0))[0];
  const working = projects.filter((x) => x.agent);
  if (working.length) return recent(working);
  const serving = projects.filter((x) => x.devServer?.running && x.devServer.previewUrl);
  if (serving.length) return recent(serving);
  return recent(projects);
}

export type PresenceKind = 'agent' | 'editor' | 'active' | 'idle' | 'submitted' | 'not-started';

export interface Presence {
  kind: PresenceKind;
  /** The state in words: "Agent working · Turbo", "Idle 4m". */
  label: string;
}

export function presenceOf(p: AdminParticipant, now: number): Presence {
  const projects = projectsOf(p);
  const working = projects.find((x) => x.agent);
  if (working) {
    const model = working.lastModel;
    return { kind: 'agent', label: model ? `Agent working · ${model}` : 'Agent working' };
  }
  if (projects.some((x) => x.open)) return { kind: 'editor', label: 'In the editor' };
  if (projects.length === 0) return { kind: 'not-started', label: "Hasn't started" };
  if (p.submission) return { kind: 'submitted', label: 'Submitted' };
  const last = p.lastActiveAt;
  if (!last) return { kind: 'idle', label: 'Idle' };
  const ago = Math.max(0, now - last);
  if (ago < JUST_NOW_MS) return { kind: 'active', label: 'Active just now' };
  const minutes = Math.floor(ago / 60_000);
  if (minutes < 60) return { kind: 'idle', label: `Idle ${minutes}m` };
  const hours = Math.floor(minutes / 60);
  return { kind: 'idle', label: hours < 48 ? `Idle ${hours}h` : `Idle ${Math.floor(hours / 24)}d` };
}

export const BOARD_FILTERS = [
  { id: 'all', label: 'All' },
  { id: 'online', label: 'Online' },
  { id: 'agent', label: 'Agent working' },
  { id: 'server', label: 'Dev server up' },
  { id: 'submitted', label: 'Submitted' },
  { id: 'not-started', label: 'Not started' },
] as const;
export type BoardFilter = (typeof BOARD_FILTERS)[number]['id'];

export function matchesFilter(p: AdminParticipant, filter: BoardFilter): boolean {
  const projects = projectsOf(p);
  switch (filter) {
    case 'online':
      return Boolean(p.online);
    case 'agent':
      return projects.some((x) => x.agent);
    case 'server':
      return projects.some((x) => x.devServer?.running);
    case 'submitted':
      return Boolean(p.submission);
    case 'not-started':
      return projects.length === 0;
    default:
      return true;
  }
}

/**
 * Agents at work first, then whoever is online, then the rest by who was
 * active last. Inside the first two groups the order is by name: "last
 * active" changes every few seconds for someone who is working, and a tile
 * that moves reloads its live preview.
 */
export function compareForBoard(a: AdminParticipant, b: AdminParticipant): number {
  const rank = (p: AdminParticipant) => (projectsOf(p).some((x) => x.agent) ? 0 : p.online ? 1 : 2);
  const tier = rank(a);
  return (
    tier - rank(b) ||
    (tier === 2 ? (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) : 0) ||
    (a.name ?? '').localeCompare(b.name ?? '') ||
    a.id.localeCompare(b.id)
  );
}

/** What a contestant's dev server may do inside the admin's page. Its address is a capability: loaded as is, never logged. */
export const PREVIEW_SANDBOX = 'allow-same-origin allow-scripts allow-forms allow-popups allow-modals';
