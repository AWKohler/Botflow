/**
 * Hackathons end to end below the UI: the admin runs the event, contestants
 * join with the code, projects created against the clock belong to it, and a
 * turn there runs on the lineup, decided on the server.
 */
import { and, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  chatSessions,
  hackathonEvents,
  hackathonParticipants,
  hackathonProjects,
  hackathons,
  serviceCredentials,
} from '@/db/schema';
import { createThread, threadModel } from '@/lib/agent/threads';
import { getUserCredentials, setUserCredentials } from '@/lib/user-credentials';
import { createUser, signInAs } from '@/test/auth';
import { currentTestDb, setupTestDb } from '@/test/db';
import { createProject } from '@/test/factories';
import { fakeRedis } from '@/test/redis-fake';
import { callRoute, readJson } from '@/test/route';
import { addModel, control, draftHackathon, joinAs, openHackathon, startedHackathon } from '@/test/hackathon';
import { PATCH as patchThread } from '@/app/api/projects/[id]/threads/[threadId]/route';
import { POST as postThread } from '@/app/api/projects/[id]/threads/route';
import { GET as getState } from '@/app/api/hackathon/route';
import { POST as postJoin } from '@/app/api/hackathon/join/route';
import { POST as postSubmit } from '@/app/api/hackathon/submit/route';
import * as adminList from '@/app/api/hackathon-admin/hackathons/route';
import * as adminOne from '@/app/api/hackathon-admin/hackathons/[id]/route';
import * as adminControl from '@/app/api/hackathon-admin/hackathons/[id]/control/route';
import * as adminLive from '@/app/api/hackathon-admin/hackathons/[id]/live/route';
import * as adminModels from '@/app/api/hackathon-admin/hackathons/[id]/models/route';
import * as adminModel from '@/app/api/hackathon-admin/hackathons/[id]/models/[modelId]/route';
import * as adminParticipant from '@/app/api/hackathon-admin/hackathons/[id]/participants/[participantId]/route';
import * as adminJudging from '@/app/api/hackathon-admin/hackathons/[id]/judging/route';
import { GET as panelSimHosts } from '@/app/api/panel/sim-hosts/route';
import type { AdminDetailResponse } from './admin-types';
import { updateHackathon, updateModel, updateParticipant } from './admin-actions';
import { adminLive as loadLive } from './admin';
import type { HackathonStateResponse } from './shared';
import { effectiveStatus } from './shared';
import { getHackathon, joinHackathon, tagProjectIfInHackathon } from './store';
import { recordHackathonUsage, usageReport } from './spend';
import { hackathonPrincipal, resolveHackathonTurn } from './turn';

vi.hoisted(() => {
  process.env.PANEL_ADMIN_USER_IDS = 'admin_1';
  process.env.HACKATHON_ADMIN_USER_IDS = 'hk_admin';
  process.env.SESSION_COOKIE_SECRET ??= 'test-session-cookie-secret-at-least-32-chars';
  process.env.OPENAI_API_KEY = 'sk-openai-PLATFORM-SECRET';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-PLATFORM-SECRET';
});

setupTestDb();

const ORIGIN = { origin: 'http://localhost:3000' };
const db = () => currentTestDb();

async function state(userId: string, projectId?: string): Promise<HackathonStateResponse> {
  await signInAs(userId);
  const res = await callRoute(getState, { path: '/api/hackathon', ...(projectId ? { search: { projectId } } : {}) });
  expect(res.status).toBe(200);
  return readJson<HackathonStateResponse>(res);
}

/** A contestant's project in a live hackathon, with one lineup entry. */
async function contestantProject(opts: { settings?: Parameters<typeof startedHackathon>[0] } = {}) {
  const h = await startedHackathon(opts.settings);
  const modelId = await addModel(h.id);
  const participant = await joinAs(h, 'u1');
  const project = await createProject({ userId: 'u1' });
  await tagProjectIfInHackathon(project.id, 'u1', project.name);
  return { h, modelId, participant, project };
}

describe('the admin API is the platform admin\'s only', () => {
  test('anyone else gets a 404 on reads and never reaches a write', async () => {
    const h = await draftHackathon();
    await signInAs('u1');
    expect((await callRoute(adminList.GET, { path: '/api/hackathon-admin/hackathons' })).status).toBe(404);
    expect((await callRoute(adminOne.GET, { path: `/x`, params: { id: h.id } })).status).toBe(404);
    expect((await callRoute(adminLive.GET, { path: `/x`, params: { id: h.id } })).status).toBe(404);
    const write = await callRoute(adminControl.POST, { method: 'POST', path: '/x', params: { id: h.id }, headers: ORIGIN, body: { action: 'start' } });
    expect(write.status).toBe(404);
    expect((await getHackathon(h.id))?.status).toBe('draft');
  });

  test('a cross-site write is refused even for the admin', async () => {
    const h = await draftHackathon();
    await signInAs('admin_1');
    const res = await callRoute(adminControl.POST, { method: 'POST', path: '/x', params: { id: h.id }, body: { action: 'start' } });
    expect(res.status).toBe(403);
    expect((await getHackathon(h.id))?.status).toBe('draft');
  });

  test('a hackathon admin runs hackathons but has no admin panel; owners are hackathon admins too', async () => {
    const h = await draftHackathon();
    await signInAs('hk_admin');
    expect((await callRoute(adminList.GET, { path: '/api/hackathon-admin/hackathons' })).status).toBe(200);
    const mine = await callRoute(adminOne.GET, { path: '/x', params: { id: h.id } });
    expect(mine.status).toBe(200);
    expect((await readJson<AdminDetailResponse>(mine)).viewerIsOwner).toBe(false);
    const write = await callRoute(adminControl.POST, { method: 'POST', path: '/x', params: { id: h.id }, headers: ORIGIN, body: { action: 'open' } });
    expect(write.status).toBe(200);
    expect((await callRoute(panelSimHosts, { path: '/api/panel/sim-hosts' })).status).toBe(404);

    await signInAs('admin_1');
    const owner = await callRoute(adminOne.GET, { path: '/x', params: { id: h.id } });
    expect((await readJson<AdminDetailResponse>(owner)).viewerIsOwner).toBe(true);
  });

  test('ids that are not ids are a 404, not a query', async () => {
    await signInAs('admin_1');
    expect((await callRoute(adminOne.GET, { path: '/x', params: { id: 'x1' } })).status).toBe(404);
  });
});

describe('running the event', () => {
  test('create gives a draft with a join code; the lifecycle walks lobby → clock → judging → results', async () => {
    await signInAs('admin_1');
    const created = await callRoute(adminList.POST, {
      method: 'POST',
      path: '/api/hackathon-admin/hackathons',
      headers: ORIGIN,
      body: { name: 'Winter Jam', durationMinutes: 90 },
    });
    expect(created.status).toBe(201);
    const { id } = await readJson<{ id: string }>(created);
    const [row] = await db().select().from(hackathons).where(eq(hackathons.id, id));
    expect(row).toMatchObject({ status: 'draft', durationMinutes: 90, createdBy: 'admin_1' });
    expect(row.joinCode).toMatch(/^[A-Z2-9]{6}$/);

    const act = async (body: Record<string, unknown>) => {
      const res = await callRoute(adminControl.POST, { method: 'POST', path: '/x', params: { id }, headers: ORIGIN, body });
      return { status: res.status, body: await readJson<{ error?: string }>(res) };
    };
    const now = async () => (await db().select().from(hackathons).where(eq(hackathons.id, id)))[0];

    expect((await act({ action: 'pause' })).status).toBe(409); // nothing to pause yet
    expect((await act({ action: 'open' })).status).toBe(200);
    expect((await act({ action: 'start' })).status).toBe(200);
    let h = await now();
    expect(h.status).toBe('live');
    expect(h.endsAt!.getTime() - h.startedAt!.getTime()).toBe(90 * 60_000);

    expect((await act({ action: 'pause' })).status).toBe(200);
    h = await now();
    expect(h.status).toBe('paused');
    expect(h.pausedRemainingMs).toBeGreaterThan(89 * 60_000);

    // Time added while paused lengthens what is left, and the window.
    expect((await act({ action: 'extend', minutes: 15 })).status).toBe(200);
    h = await now();
    expect(h.pausedRemainingMs).toBeGreaterThan(104 * 60_000);
    expect(h.durationMinutes).toBe(105);

    expect((await act({ action: 'resume' })).status).toBe(200);
    h = await now();
    expect(h.status).toBe('live');
    expect(h.pausedRemainingMs).toBeNull();
    expect(h.endsAt!.getTime() - Date.now()).toBeGreaterThan(104 * 60_000);

    // Taking off more than is left is refused; ending is its own action.
    expect((await act({ action: 'extend', minutes: -600 })).status).toBe(409);
    expect((await act({ action: 'judging' })).status).toBe(409);
    expect((await act({ action: 'end' })).status).toBe(200);
    expect((await now()).status).toBe('ended');

    // More time after the end restarts the clock.
    expect((await act({ action: 'extend', minutes: 5 })).status).toBe(200);
    expect((await now()).status).toBe('live');
    expect((await act({ action: 'end' })).status).toBe(200);

    expect((await act({ action: 'judging' })).status).toBe(200);
    h = await now();
    expect(h.status).toBe('judging');
    expect(h.settings.submissionsLocked).toBe(true);
    expect((await act({ action: 'complete' })).status).toBe(200);
    expect((await now()).status).toBe('complete');
    expect((await act({ action: 'reopen' })).status).toBe(200);
    expect((await now()).status).toBe('judging');
  });

  test('time running out ends it without anything flipping the row', async () => {
    const h = await startedHackathon({ durationMinutes: 5 });
    await db().update(hackathons).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(hackathons.id, h.id));
    fakeRedis.reset();
    const current = await getHackathon(h.id);
    expect(current?.status).toBe('live');
    expect(effectiveStatus(current!)).toBe('ended');
    // …and judging can start from there.
    expect((await control(h.id, { action: 'judging' })).ok).toBe(true);
  });

  test('settings: unknown keys are refused; the length is fixed once the clock runs; a live one can\'t be deleted', async () => {
    const h = await startedHackathon();
    expect((await updateHackathon(h.id, { status: 'complete' })).ok).toBe(false);
    expect((await updateHackathon(h.id, { durationMinutes: 10 })).ok).toBe(false);
    expect((await updateHackathon(h.id, { settings: { allowPersonalModels: true } })).ok).toBe(true);
    expect((await getHackathon(h.id))?.settings).toMatchObject({ allowPersonalModels: true, convexMode: 'byoc' });

    await signInAs('admin_1');
    const del = await callRoute(adminOne.DELETE, { method: 'DELETE', path: '/x', params: { id: h.id }, headers: ORIGIN });
    expect(del.status).toBe(409);
    await control(h.id, { action: 'end' });
    expect((await callRoute(adminOne.DELETE, { method: 'DELETE', path: '/x', params: { id: h.id }, headers: ORIGIN })).status).toBe(200);
    expect(await db().select().from(hackathons)).toHaveLength(0);
  });

  test('a new join code replaces the old one', async () => {
    const h = await openHackathon();
    await control(h.id, { action: 'regenerate_code' });
    await createUser({ id: 'u1' });
    expect((await joinHackathon('u1', h.joinCode, 'U')).ok).toBe(false);
    const fresh = (await getHackathon(h.id))!.joinCode;
    expect(fresh).not.toBe(h.joinCode);
    expect((await joinHackathon('u1', fresh, 'U')).ok).toBe(true);
  });
});

describe('joining', () => {
  async function join(userId: string, code: string) {
    await signInAs(userId);
    const res = await callRoute(postJoin, { method: 'POST', path: '/api/hackathon/join', headers: ORIGIN, body: { code } });
    return { status: res.status, body: await readJson<{ error?: string; reason?: string; name?: string }>(res) };
  }

  test('the code gets you in, however it is typed; the tab shows for everyone while one runs', async () => {
    const h = await openHackathon({ name: 'Winter Jam' });
    expect((await state('u1')).active).toBe(true);
    expect((await state('u1')).hackathon).toBeNull();

    const typed = `${h.joinCode.slice(0, 3).toLowerCase()}-${h.joinCode.slice(3).toLowerCase()} `;
    const res = await join('u1', typed);
    expect(res).toMatchObject({ status: 200, body: { name: 'Winter Jam' } });
    const mine = await state('u1');
    expect(mine.hackathon).toMatchObject({ id: h.id, status: 'open', participantCount: 1 });
    expect(mine.me).toMatchObject({ status: 'active', displayName: 'u1' });
    // Joining twice is harmless.
    expect((await join('u1', h.joinCode)).status).toBe(200);
    expect(await db().select().from(hackathonParticipants)).toHaveLength(1);
  });

  test('a draft is invisible: its code does nothing and no tab shows', async () => {
    const h = await draftHackathon();
    expect((await state('u1')).active).toBe(false);
    expect(await join('u1', h.joinCode)).toMatchObject({ status: 404, body: { reason: 'bad_code' } });
    expect(await join('u1', 'ZZZZZZ')).toMatchObject({ status: 404 });
    expect((await join('u1', 'nope')).status).toBe(400);
  });

  test('closed, full, removed and already-in-another are refused with the reason', async () => {
    const full = await openHackathon();
    await updateHackathon(full.id, { maxParticipants: 1 });
    await joinAs(full, 'u1');
    expect(await join('u2', full.joinCode)).toMatchObject({ status: 409, body: { reason: 'full' } });

    const other = await openHackathon({ name: 'Other' });
    expect(await join('u1', other.joinCode)).toMatchObject({ status: 409, body: { reason: 'in_another' } });

    await updateHackathon(other.id, { joinsOpen: false });
    expect(await join('u3', other.joinCode)).toMatchObject({ status: 409, body: { reason: 'closed' } });

    const [p] = await db().select().from(hackathonParticipants).where(eq(hackathonParticipants.userId, 'u1'));
    await updateParticipant(full.id, p.id, { status: 'removed' });
    expect(await join('u1', full.joinCode)).toMatchObject({ status: 409, body: { reason: 'removed' } });
  });

  test('signed out is a 401; a cross-site join is refused', async () => {
    const h = await openHackathon();
    expect((await callRoute(postJoin, { method: 'POST', path: '/x', headers: ORIGIN, body: { code: h.joinCode } })).status).toBe(401);
    await signInAs('u1');
    expect((await callRoute(postJoin, { method: 'POST', path: '/x', body: { code: h.joinCode } })).status).toBe(403);
  });
});

describe('projects and threads', () => {
  test('a project created while the clock runs is the hackathon\'s; before the start, or by a non-contestant, it is not', async () => {
    const h = await openHackathon();
    await joinAs(h, 'u1');
    const early = await createProject({ userId: 'u1' });
    expect(await tagProjectIfInHackathon(early.id, 'u1', 'early')).toBeNull();

    await control(h.id, { action: 'start' });
    const during = await createProject({ userId: 'u1' });
    expect((await tagProjectIfInHackathon(during.id, 'u1', 'during'))?.id).toBe(h.id);
    await createUser({ id: 'stranger' });
    const theirs = await createProject({ userId: 'stranger' });
    expect(await tagProjectIfInHackathon(theirs.id, 'stranger', 'x')).toBeNull();

    const rows = await db().select().from(hackathonProjects);
    expect(rows.map((r) => r.projectId)).toEqual([during.id]);
    const mine = await state('u1', during.id);
    expect(mine.projectInHackathon).toBe(true);
    expect(mine.projects.map((p) => p.id)).toEqual([during.id]);
    expect((await state('u1', early.id)).projectInHackathon).toBe(false);
  });

  test('a new thread there starts on the hackathon\'s default; older clients still read a Botflow model', async () => {
    const { project } = await contestantProject();
    const thread = await createThread(project, 'u1');
    expect(thread.model).toBe('hk:default');
    // Anything that only knows Botflow models gets a valid one.
    expect(threadModel(thread, project)).toBe('gpt-6-luna');

    const plain = await createProject({ userId: 'u1' });
    expect((await createThread(plain, 'u1')).model).toBe('gpt-6-luna');
  });

  test('picking a lineup entry is stored on the thread alone; an entry of another hackathon is refused', async () => {
    const { h, modelId, project } = await contestantProject();
    const thread = await createThread(project, 'u1');
    await signInAs('u1');
    const patch = (body: Record<string, unknown>) =>
      callRoute(patchThread, { method: 'PATCH', path: '/x', params: { id: project.id, threadId: thread.id }, body });

    const ok = await patch({ hackathonModel: modelId });
    expect(ok.status).toBe(200);
    expect((await readJson<{ thread: { model: string; hackathonModel: string } }>(ok)).thread).toMatchObject({
      model: 'gpt-6-luna',
      hackathonModel: modelId,
    });
    const [stored] = await db().select().from(chatSessions).where(eq(chatSessions.id, thread.id));
    expect(stored.model).toBe(`hk:${modelId}`);
    // The project's own default (read by every other client) is untouched.
    expect(project.model).not.toMatch(/^hk:/);

    const elsewhere = await draftHackathon({ name: 'Elsewhere' });
    const foreign = await addModel(elsewhere.id);
    expect((await patch({ hackathonModel: foreign })).status).toBe(400);
    expect((await patch({ hackathonModel: 'not-an-id' })).status).toBe(400);

    // A project outside any hackathon has no hackathon models at all.
    const plain = await createProject({ userId: 'u1' });
    const plainThread = await createThread(plain, 'u1');
    const res = await callRoute(patchThread, {
      method: 'PATCH',
      path: '/x',
      params: { id: plain.id, threadId: plainThread.id },
      body: { hackathonModel: modelId },
    });
    expect(res.status).toBe(400);
    void h;
  });

  test('a new chat can be started on a hackathon model', async () => {
    const { modelId, project } = await contestantProject();
    await signInAs('u1');
    const res = await callRoute(postThread, { method: 'POST', path: '/x', params: { id: project.id }, body: { model: 'gpt-6-luna', hackathonModel: modelId } });
    expect((await readJson<{ thread: { hackathonModel: string } }>(res)).thread.hackathonModel).toBe(modelId);
  });
});

describe('which model a turn runs, decided on the server', () => {
  const resolve = (projectId: string, storedModel: string | null, userId = 'u1') =>
    resolveHackathonTurn({ userId, projectId, storedModel });

  test('a contestant\'s turn in a hackathon project runs the lineup entry', async () => {
    const { modelId, project } = await contestantProject();
    const turn = await resolve(project.id, 'hk:default');
    expect(turn).toMatchObject({ kind: 'hackathon', turn: { entry: { id: modelId, harness: 'opencode', source: 'platform' } } });
    // Their own model stored on the thread doesn't get around it.
    expect((await resolve(project.id, 'claude-fable-5-2')).kind).toBe('hackathon');
  });

  test('their own models are used only where the hackathon allows them', async () => {
    const { h, project } = await contestantProject();
    await updateHackathon(h.id, { settings: { allowPersonalModels: true } });
    expect(await resolve(project.id, 'claude-fable-5-2')).toEqual({ kind: 'none' });
    expect((await resolve(project.id, 'hk:default')).kind).toBe('hackathon');
  });

  test('not a hackathon turn: another project, someone who isn\'t a contestant, a removed contestant, or after the end', async () => {
    const { h, participant, project } = await contestantProject();
    const plain = await createProject({ userId: 'u1' });
    expect(await resolve(plain.id, 'hk:default')).toEqual({ kind: 'none' });
    await createUser({ id: 'friend' });
    expect(await resolve(project.id, 'hk:default', 'friend')).toEqual({ kind: 'none' });

    await updateParticipant(h.id, participant.id, { status: 'removed' });
    expect(await resolve(project.id, 'hk:default')).toEqual({ kind: 'none' });
    await updateParticipant(h.id, participant.id, { status: 'active' });
    expect((await resolve(project.id, 'hk:default')).kind).toBe('hackathon');

    await control(h.id, { action: 'end' });
    expect(await resolve(project.id, 'hk:default')).toEqual({ kind: 'none' });
  });

  test('paused, nothing switched on, and a model with nothing to serve it are refused in words', async () => {
    const { h, modelId, project } = await contestantProject();
    await control(h.id, { action: 'pause' });
    expect(await resolve(project.id, 'hk:default')).toMatchObject({ kind: 'refuse', reason: 'hackathon_paused' });
    await control(h.id, { action: 'resume' });

    await updateModel(h.id, modelId, { enabled: false });
    expect(await resolve(project.id, 'hk:default')).toMatchObject({ kind: 'refuse', reason: 'hackathon_no_models' });

    // A plan-backed entry with no plan connected.
    const plan = await addModel(h.id, { label: 'Free Claude', source: 'claude-plan', harness: 'claude-code', baseModelId: 'claude-sonnet-5-5' });
    expect(await resolve(project.id, `hk:${plan}`)).toMatchObject({ kind: 'refuse', reason: 'hackathon_model_unavailable' });
    await setUserCredentials(hackathonPrincipal(h.id), { claudeOAuthAccessToken: 'hk-claude-token' });
    expect(await resolve(project.id, `hk:${plan}`)).toMatchObject({ kind: 'hackathon', turn: { entry: { id: plan, harness: 'claude-code' } } });
  });

  test('switching an entry off moves its threads to the default; a used-up budget refuses', async () => {
    const { h, modelId, project } = await contestantProject();
    const second = await addModel(h.id, { label: 'Second', baseModelId: 'gpt-6.2-sol', budgetUsd: 1 });
    expect(await resolve(project.id, `hk:${second}`)).toMatchObject({ kind: 'hackathon', turn: { entry: { id: second } } });

    await recordHackathonUsage({
      hackathonId: h.id,
      userId: 'u1',
      entry: { id: second, label: 'Second', source: 'platform' },
      usage: { inputTokens: 1_000_000, outputTokens: 0, cachedReadTokens: 0, cacheWriteTokens: 0 },
      costMicros: 2_000_000,
    });
    // Redis lost its running totals: they are rebuilt from the ledger.
    fakeRedis.reset();
    expect(await resolve(project.id, `hk:${second}`)).toMatchObject({ kind: 'refuse', reason: 'hackathon_budget' });
    // The contestant sees it marked, and the default is still usable.
    expect((await state('u1')).models.find((m) => m.id === second)?.exhausted).toBe(true);

    await updateModel(h.id, second, { enabled: false });
    expect(await resolve(project.id, `hk:${second}`)).toMatchObject({ kind: 'hackathon', turn: { entry: { id: modelId } } });
  });
});

describe('the lineup contestants see', () => {
  test('only entries that are on, in the admin\'s order, with nothing about who serves them', async () => {
    const h = await startedHackathon();
    const a = await addModel(h.id, { label: 'A', glyph: '🅰️' });
    const b = await addModel(h.id, { label: 'B', source: 'endpoint', harness: 'codex', baseModelId: null, apiModelId: 'local', endpointBaseUrl: 'http://10.0.0.5:8000/v1', endpointApiKey: 'sk-endpoint-SECRET' });
    const c = await addModel(h.id, { label: 'C', enabled: false });
    await joinAs(h, 'u1');

    await signInAs('admin_1');
    const reorder = await callRoute(adminModels.PUT, { method: 'PUT', path: '/x', params: { id: h.id }, headers: ORIGIN, body: { order: [b, a, c] } });
    expect(reorder.status).toBe(200);

    const mine = await state('u1');
    expect(mine.models.map((m) => m.label)).toEqual(['B', 'A']);
    const raw = JSON.stringify(mine);
    expect(raw).not.toContain('sk-endpoint-SECRET');
    expect(raw).not.toContain('10.0.0.5');
    expect(raw).not.toContain('endpoint');

    // The admin sees how it is served, but never the key back.
    await signInAs('admin_1');
    const detail = await readJson<{ models: Record<string, unknown>[] }>(
      await callRoute(adminOne.GET, { path: '/x', params: { id: h.id } }),
    );
    expect(JSON.stringify(detail)).not.toContain('sk-endpoint-SECRET');
    expect(detail.models.find((m) => m.id === b)).toMatchObject({ hasEndpointKey: true, endpointBaseUrl: 'http://10.0.0.5:8000/v1' });
  });

  test('editing an entry keeps its key unless a new one is sent; a platform entry always serves the Botflow model', async () => {
    const h = await draftHackathon();
    const id = await addModel(h.id, { label: 'Local', source: 'endpoint', harness: 'opencode', baseModelId: null, apiModelId: 'm', endpointBaseUrl: 'https://llm.test/v1/', endpointApiKey: 'key-1' });
    await signInAs('admin_1');
    const patch = (body: Record<string, unknown>) =>
      callRoute(adminModel.PATCH, { method: 'PATCH', path: '/x', params: { id: h.id, modelId: id }, headers: ORIGIN, body });
    const row = async () => (await db().query.hackathonModels.findMany()).find((m) => m.id === id)!;

    expect((await patch({ label: 'Renamed', glyph: 'icon:rocket' })).status).toBe(200);
    let m = await row();
    expect(m).toMatchObject({ label: 'Renamed', glyph: 'icon:rocket', endpointBaseUrl: 'https://llm.test/v1' });
    const keyBefore = m.endpointApiKeyEnc;
    expect(keyBefore).toBeTruthy();
    expect(keyBefore).not.toContain('key-1'); // encrypted at rest

    expect((await patch({ endpointApiKey: '' })).status).toBe(200);
    expect((await row()).endpointApiKeyEnc).toBeNull();

    // Swap what serves it: now a Botflow model on Botflow's key.
    expect((await patch({ source: 'platform', baseModelId: 'gpt-6.2-sol', apiModelId: 'ignored', harness: 'codex' })).status).toBe(200);
    m = await row();
    expect(m).toMatchObject({ source: 'platform', apiModelId: 'gpt-6.2-sol', harness: 'codex', endpointBaseUrl: null });

    // An agent that can't run that source is refused, field by field.
    const bad = await patch({ harness: 'claude-code' });
    expect(bad.status).toBe(400);
    expect((await readJson<{ fields: Record<string, string> }>(bad)).fields).toHaveProperty('harness');
  });
});

describe('submitting', () => {
  async function submit(userId: string, body: Record<string, unknown>) {
    await signInAs(userId);
    const res = await callRoute(postSubmit, { method: 'POST', path: '/x', headers: ORIGIN, body });
    return { status: res.status, body: await readJson<{ error?: string }>(res) };
  }

  test('only a project created in the hackathon, by its owner, while submissions are open', async () => {
    const { h, project } = await contestantProject();
    const outside = await createProject({ userId: 'u1' });
    await joinAs(h, 'u2');
    const theirs = await createProject({ userId: 'u2' });
    await tagProjectIfInHackathon(theirs.id, 'u2', 'theirs');

    expect((await submit('u1', { hackathonId: h.id, projectId: outside.id })).status).toBe(400);
    expect((await submit('u1', { hackathonId: h.id, projectId: theirs.id })).status).toBe(400);
    expect((await submit('u1', { hackathonId: h.id, projectId: project.id, note: 'It rhymes' })).status).toBe(200);
    expect((await state('u1')).me).toMatchObject({ submittedProjectId: project.id, submissionNote: 'It rhymes' });

    // Change of heart, then back.
    expect((await submit('u1', { hackathonId: h.id, projectId: null })).status).toBe(200);
    expect((await state('u1')).me?.submittedProjectId).toBeNull();
    expect((await submit('u1', { hackathonId: h.id, projectId: project.id })).status).toBe(200);

    await control(h.id, { action: 'end' });
    await control(h.id, { action: 'judging' });
    expect(await submit('u1', { hackathonId: h.id, projectId: null })).toMatchObject({ status: 409 });
    expect((await state('u1')).hackathon?.submissionsLocked).toBe(true);
  });

  test('judging: scores, a winner, and a reveal the contestants then see', async () => {
    const { h, participant, project } = await contestantProject();
    await submit('u1', { hackathonId: h.id, projectId: project.id });
    await control(h.id, { action: 'end' });
    await control(h.id, { action: 'judging' });

    await signInAs('admin_1');
    const put = (body: Record<string, unknown>) =>
      callRoute(adminJudging.PUT, { method: 'PUT', path: '/x', params: { id: h.id }, headers: ORIGIN, body });
    const judging = async () =>
      readJson<{ submissions: { participantId: string; total: number; maxTotal: number }[]; hackathon: { awards: { id: string; participantId: string | null; revealedAt: string | null }[] } }>(
        await callRoute(adminJudging.GET, { path: '/x', params: { id: h.id } }),
      );

    expect((await put({ scores: [
      { participantId: participant.id, criterionId: 'idea', judge: 'Ann', score: 8 },
      { participantId: participant.id, criterionId: 'idea', judge: 'Bo', score: 6 },
      { participantId: participant.id, criterionId: 'polish', judge: 'Ann', score: 99 }, // capped at the criterion's max
    ] })).status).toBe(200);
    let j = await judging();
    expect(j.submissions).toEqual([expect.objectContaining({ participantId: participant.id, total: 17, maxTotal: 30 })]);
    expect((await put({ scores: [{ participantId: participant.id, criterionId: 'made-up', judge: 'Ann', score: 1 }] })).status).toBe(400);

    const award = j.hackathon.awards[0];
    expect((await put({ reveal: { awardId: award.id, revealed: true } })).status).toBe(409); // no winner yet
    expect((await put({ awards: [{ id: award.id, title: 'Winner', participantId: participant.id }] })).status).toBe(200);
    expect((await put({ reveal: { awardId: award.id, revealed: true } })).status).toBe(200);

    // Contestants see results only once they are announced.
    expect((await state('u1')).results).toEqual([]);
    await control(h.id, { action: 'complete' });
    expect((await state('u1')).results).toEqual([
      { awardId: award.id, title: 'Winner', winner: expect.objectContaining({ displayName: 'u1', isMe: true }) },
    ]);

    // Changing the winner hides it again until it is revealed anew.
    await joinHackathon('u1', h.joinCode, 'u1');
    await signInAs('admin_1');
    await put({ awards: [{ id: award.id, title: 'Winner', participantId: null }] });
    j = await judging();
    expect(j.hackathon.awards[0]).toMatchObject({ participantId: null, revealedAt: null });
  });
});

describe('what the admin sees', () => {
  test('the board: contestants, their projects and the money, split by who paid', async () => {
    const { h, modelId, project } = await contestantProject();
    const plan = await addModel(h.id, { label: 'Free Claude', source: 'claude-plan', harness: 'claude-code', baseModelId: 'claude-sonnet-5-5' });
    const usage = { inputTokens: 1000, outputTokens: 100, cachedReadTokens: 0, cacheWriteTokens: 0 };
    await recordHackathonUsage({ hackathonId: h.id, userId: 'u1', entry: { id: modelId, label: 'Hackathon Luna', source: 'platform' }, usage, costMicros: 150 });
    await recordHackathonUsage({ hackathonId: h.id, userId: 'u1', entry: { id: plan, label: 'Free Claude', source: 'claude-plan' }, usage, costMicros: 3000 });

    const live = (await loadLive(h.id))!;
    expect(live.totals).toMatchObject({ participants: 1, projects: 1, requests: 2, costMicros: 3150, planMicros: 3000, billedMicros: 150 });
    expect(live.participants[0]).toMatchObject({ userId: 'u1', name: 'u1', usage: { billedMicros: 150, planMicros: 3000 } });
    expect(live.participants[0].projects[0]).toMatchObject({ id: project.id, agent: null, devServer: { running: false } });
    expect(live.events.map((e) => e.type)).toEqual(expect.arrayContaining(['joined', 'project_created', 'status']));

    const report = await usageReport(h.id);
    expect(report.byModel[plan]).toMatchObject({ funding: 'plan', billedMicros: 0 });
    expect(report.byModel[modelId]).toMatchObject({ funding: 'api', billedMicros: 150 });
  });

  test('looking at a contestant shows only their own hackathon projects, and the conversation read only', async () => {
    const { h, participant, project } = await contestantProject();
    const thread = await createThread(project, 'u1');
    const { chatMessages } = await import('@/db/schema');
    await db().insert(chatMessages).values([
      { sessionId: thread.id, messageId: 'm1', role: 'user', content: { parts: [{ type: 'text', text: 'Build a todo app' }] }, userId: 'u1', createdAt: new Date(Date.now() - 2000) },
      { sessionId: thread.id, messageId: 'm2', role: 'assistant', content: { parts: [{ type: 'tool-write', input: {} }, { type: 'text', text: 'Done.' }] }, createdAt: new Date(Date.now() - 1000) },
    ]);
    const before = await db().select().from(chatSessions).where(eq(chatSessions.projectId, project.id));
    const otherProject = await createProject({ userId: 'u1' }); // not the hackathon's

    await signInAs('admin_1');
    const res = await callRoute(adminParticipant.GET, {
      path: '/x',
      params: { id: h.id, participantId: participant.id },
      search: { projectId: otherProject.id },
    });
    const detail = await readJson<{ project: { id: string } | null; transcript: { role: string; text: string; tools: string[] }[] }>(res);
    // The id asked for isn't one of the hackathon's: the contestant's hackathon project is shown instead.
    expect(detail.project?.id).toBe(project.id);
    expect(detail.transcript).toEqual([
      expect.objectContaining({ role: 'user', text: 'Build a todo app' }),
      expect.objectContaining({ role: 'assistant', text: 'Done.', tools: ['write'] }),
    ]);
    // Watching changes nothing in the contestant's project.
    expect(await db().select().from(chatSessions).where(eq(chatSessions.projectId, project.id))).toEqual(before);
    expect(await fakeRedis.keys('thread-presence:*')).toEqual([]);
  });
});

describe("the hackathon's own sign-ins", () => {
  test('are kept apart from every person\'s, encrypted at rest', async () => {
    const h = await draftHackathon();
    await createUser({ id: 'admin_1', privateMetadata: { claudeOAuthAccessToken: 'ADMIN-PERSONAL-TOKEN' } });
    const principal = hackathonPrincipal(h.id);
    await setUserCredentials(principal, { claudeOAuthAccessToken: 'HACKATHON-TOKEN', claudeOAuthExpiresAt: 123 });

    expect((await getUserCredentials(principal)).claudeOAuthAccessToken).toBe('HACKATHON-TOKEN');
    expect((await getUserCredentials('admin_1')).claudeOAuthAccessToken).toBe('ADMIN-PERSONAL-TOKEN');
    const [row] = await db().select().from(serviceCredentials).where(eq(serviceCredentials.principal, principal));
    expect(row.data).not.toContain('HACKATHON-TOKEN');

    // A partial write merges; a fresh cache reads the same thing back.
    await setUserCredentials(principal, { codexOAuthAccessToken: 'CHATGPT' });
    fakeRedis.reset();
    expect(await getUserCredentials(principal)).toMatchObject({ claudeOAuthAccessToken: 'HACKATHON-TOKEN', codexOAuthAccessToken: 'CHATGPT', openaiApiKey: null });
  });
});

describe('the feed', () => {
  test('records what happened, in order', async () => {
    const { h, project } = await contestantProject();
    await signInAs('u1');
    await callRoute(postSubmit, { method: 'POST', path: '/x', headers: ORIGIN, body: { hackathonId: h.id, projectId: project.id } });
    await control(h.id, { action: 'announce', text: 'Pizza is here' });
    const events = await db().select().from(hackathonEvents).where(and(eq(hackathonEvents.hackathonId, h.id)));
    expect(events.map((e) => e.type)).toEqual(expect.arrayContaining(['status', 'joined', 'project_created', 'submitted', 'announcement']));
    expect((await state('u1')).hackathon?.announcement).toMatchObject({ text: 'Pizza is here' });
  });
});
