/**
 * Hackathon fixtures: a hackathon in a given state, lineup entries and
 * contestants, made through the same functions the admin API calls.
 *
 *   const h = await startedHackathon();
 *   const model = await addModel(h.id, { source: 'platform', baseModelId: 'gpt-6-luna' });
 *   await joinAs(h, 'u1');
 */
import { eq } from 'drizzle-orm';
import { hackathons } from '@/db/schema';
import { controlHackathon, createHackathon, createModel, updateHackathon } from '@/lib/hackathon/admin-actions';
import { joinHackathon } from '@/lib/hackathon/store';
import type { HackathonSettings } from '@/db/schema';
import { createUser } from './auth';
import { currentTestDb } from './db';

export const HACKATHON_ADMIN = 'admin_1';

export interface TestHackathon {
  id: string;
  joinCode: string;
}

async function must<T>(result: { ok: true; value: T } | { ok: false; error: string }): Promise<T> {
  if (!result.ok) throw new Error(`hackathon fixture failed: ${result.error}`);
  return result.value;
}

/** A draft hackathon. */
export async function draftHackathon(
  opts: { name?: string; durationMinutes?: number; settings?: Partial<HackathonSettings> } = {},
): Promise<TestHackathon> {
  const { id } = await must(
    await createHackathon(HACKATHON_ADMIN, { name: opts.name ?? 'Test Jam', durationMinutes: opts.durationMinutes ?? 120 }),
  );
  if (opts.settings) await must(await updateHackathon(id, { settings: opts.settings }));
  const [row] = await currentTestDb().select({ joinCode: hackathons.joinCode }).from(hackathons).where(eq(hackathons.id, id));
  return { id, joinCode: row.joinCode };
}

/** A hackathon with its lobby open (joinable, clock not started). */
export async function openHackathon(opts: Parameters<typeof draftHackathon>[0] = {}): Promise<TestHackathon> {
  const h = await draftHackathon(opts);
  await must(await controlHackathon(h.id, { action: 'open' }));
  return h;
}

/** A hackathon whose clock is running. */
export async function startedHackathon(opts: Parameters<typeof draftHackathon>[0] = {}): Promise<TestHackathon> {
  const h = await openHackathon(opts);
  await must(await controlHackathon(h.id, { action: 'start' }));
  return h;
}

export async function control(id: string, action: Record<string, unknown>) {
  return controlHackathon(id, action);
}

/** Add a lineup entry; returns its id. Defaults to a Botflow model on OpenCode. */
export async function addModel(hackathonId: string, input: Record<string, unknown> = {}): Promise<string> {
  const { id } = await must(
    await createModel(hackathonId, {
      label: 'Hackathon Luna',
      harness: 'opencode',
      source: 'platform',
      baseModelId: 'gpt-6-luna',
      ...input,
    }),
  );
  return id;
}

/** Create the user (if needed) and enter the hackathon as them. */
export async function joinAs(h: TestHackathon, userId: string, displayName = userId) {
  await createUser({ id: userId }).catch(() => {});
  const result = await joinHackathon(userId, h.joinCode, displayName);
  if (!result.ok) throw new Error(`join failed: ${result.message}`);
  return result.participant;
}
