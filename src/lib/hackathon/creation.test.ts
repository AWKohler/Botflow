/**
 * Starting a project for a hackathon (from its page): it becomes the
 * hackathon's, under the hackathon's rules on platforms and backends, and
 * when the hackathon brings its own Convex sign-in its database is created
 * there. Plus connecting that Convex account, which only
 * the admin can do and which never lands on a person's own account.
 */
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { chatSessions, hackathonProjects, projects } from '@/db/schema';
import { signConvexOAuthState } from '@/lib/convex-oauth-state';
import { getUserCredentials, setUserCredentials } from '@/lib/user-credentials';
import { createUser, signInAs } from '@/test/auth';
import { currentTestDb, setupTestDb } from '@/test/db';
import { addModel, control, draftHackathon, joinAs, openHackathon, startedHackathon } from '@/test/hackathon';
import { server } from '@/test/network';
import { callRoute, readJson } from '@/test/route';
import { createSimHost } from '@/lib/sim-hosts/store';
import type { SimHostInput } from '@/lib/sim-hosts/model';
import { convexOAuthTokenForProject } from './convex';
import { hackathonSimHostIds } from './creation';
import { hackathonPrincipal } from './turn';

vi.hoisted(() => {
  process.env.PANEL_ADMIN_USER_IDS = 'admin_1';
  process.env.SESSION_COOKIE_SECRET ??= 'test-session-cookie-secret-at-least-32-chars';
  process.env.CONVEX_OAUTH_CLIENT_ID = 'convex-client';
  process.env.CONVEX_OAUTH_CLIENT_SECRET = 'convex-secret';
  process.env.NEXT_PUBLIC_APP_URL = 'http://localhost:3000';
});

setupTestDb();
const db = () => currentTestDb();

async function start(query: Record<string, string> = {}) {
  const { GET } = await import('@/app/start/route');
  const qs = new URLSearchParams({ platform: 'sandboxed-web', name: 'Habit tracker', ...query });
  return callRoute(GET, { path: `/start?${qs}` });
}

function mockConvexCreate() {
  const calls: { authorization: string | null; body: Record<string, unknown> }[] = [];
  server.use(
    http.post('https://api.convex.dev/api/create_project', async ({ request }) => {
      calls.push({ authorization: request.headers.get('authorization'), body: (await request.json()) as Record<string, unknown> });
      return HttpResponse.json({
        projectSlug: 'bf-habit-tracker',
        deploymentName: 'happy-otter-1',
        prodUrl: 'https://happy-otter-1.convex.cloud',
        adminKey: 'prod:happy-otter-1|admin-key',
      });
    }),
  );
  return calls;
}

describe('/start for a hackathon', () => {
  /** What the hackathon page sends. */
  const forHackathon = (h: { id: string }, query: Record<string, string> = {}) => start({ hackathon: h.id, ...query });
  const errorOf = (res: Response) => new URL(res.headers.get('location') ?? '', 'http://x').searchParams.get('error');

  test('only a project started for the hackathon is its; the landing page makes a personal one, even mid-event', async () => {
    const h = await openHackathon();
    await joinAs(h, 'u1');
    await signInAs('u1');
    // The clock hasn't started: nothing can be entered yet.
    const early = await forHackathon(h, { backendType: 'none' });
    expect(early.headers.get('location')).toMatch(/\/hackathon\?error=hackathon_not_live/);
    expect(await db().select().from(projects)).toEqual([]);

    await control(h.id, { action: 'start' });
    expect((await start({ backendType: 'none' })).headers.get('location')).toMatch(/\/workspace\//);
    expect(await db().select().from(hackathonProjects)).toEqual([]);

    const res = await forHackathon(h, { backendType: 'none' });
    expect(res.headers.get('location')).toMatch(/\/workspace\//);
    const tagged = await db().select().from(hackathonProjects);
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({ hackathonId: h.id, userId: 'u1' });
  });

  test('someone who is not a contestant, or a paused clock, gets nothing', async () => {
    const h = await startedHackathon();
    await signInAs('stranger');
    expect(errorOf(await forHackathon(h, { backendType: 'none' }))).toBe('hackathon_not_live');
    await joinAs(h, 'u1');
    await control(h.id, { action: 'pause' });
    await signInAs('u1');
    expect(errorOf(await forHackathon(h, { backendType: 'none' }))).toBe('hackathon_not_live');
    expect(await db().select().from(projects)).toEqual([]);
  });

  test("with the hackathon's Convex account, every contestant's database goes there, even one with Convex of their own", async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await joinAs(h, 'u1'); // free plan, no Convex connection of their own
    await createUser({ id: 'u2', privateMetadata: { convexOAuthAccessToken: 'team:mine|own-jwt', convexBackendPreference: 'user', convexTeamId: 'mine' } });
    await joinAs(h, 'u2');
    const calls = mockConvexCreate();

    await signInAs('u1');
    const res = await forHackathon(h, { backendType: 'hackathon' });
    expect(res.headers.get('location')).toMatch(/\/workspace\/.*backendType=user/);
    await signInAs('u2');
    await forHackathon(h, { backendType: 'user' });

    expect(calls.map((c) => c.authorization)).toEqual(['Bearer team:acme-jam|hackathon-jwt', 'Bearer team:acme-jam|hackathon-jwt']);
    expect(calls[0].body).toMatchObject({ team: 'acme-jam' });
    const rows = await db().select().from(projects);
    expect(rows.find((p) => p.userId === 'u1')).toMatchObject({
      backendType: 'user',
      userConvexUrl: 'https://happy-otter-1.convex.cloud',
      userConvexDeployKey: 'prod:happy-otter-1|admin-key',
      convexDeploymentId: 'happy-otter-1',
    });
    // Nothing was written to the contestant's own connections.
    expect((await getUserCredentials('u1')).convexOAuthAccessToken).toBeNull();
    // Later Convex steps (auth setup) use the account that holds the deployment.
    for (const p of rows) expect(await convexOAuthTokenForProject(p.id, p.userId)).toBe('team:acme-jam|hackathon-jwt');
  });

  test('backends: contestants choose, every project gets one, or none do', async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await joinAs(h, 'u1');
    const calls = mockConvexCreate();
    await signInAs('u1');
    const { updateHackathon } = await import('./admin-actions');
    const backends = async () => (await db().select().from(projects)).map((p) => p.backendType);

    await forHackathon(h, { backendType: 'none' });
    expect(await backends()).toEqual(['none']);

    await updateHackathon(h.id, { settings: { backend: 'required' } });
    await forHackathon(h, { backendType: 'none' });
    expect(calls).toHaveLength(1);

    await updateHackathon(h.id, { settings: { backend: 'off' } });
    await forHackathon(h, { backendType: 'hackathon' });
    expect(calls).toHaveLength(1);
    expect((await backends()).sort()).toEqual(['none', 'none', 'user']);
  });

  test("databases on the hackathon's account with none connected: refused, nothing created", async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await joinAs(h, 'u1');
    await signInAs('u1');
    expect(errorOf(await forHackathon(h, { backendType: 'hackathon' }))).toBe('hackathon_database_unavailable');
    // Asking for no backend doesn't need the account.
    expect((await forHackathon(h, { backendType: 'none' })).headers.get('location')).toMatch(/\/workspace\//);
    expect(await db().select().from(projects)).toHaveLength(1);
  });

  test("contestants' own options: the usual rules, but a required backend is never quietly dropped", async () => {
    const h = await startedHackathon({ settings: { convexMode: 'byoc' } });
    await joinAs(h, 'u1'); // free plan, no Convex of their own
    await signInAs('u1');
    await forHackathon(h);
    expect((await db().select().from(projects)).map((p) => p.backendType)).toEqual(['none']);

    const { updateHackathon } = await import('./admin-actions');
    await updateHackathon(h.id, { settings: { backend: 'required' } });
    const res = await forHackathon(h, { backendType: 'none' });
    expect(res.headers.get('location')).toMatch(/^http:\/\/[^/]+\/hackathon\?error=/);
    expect(await db().select().from(projects)).toHaveLength(1);
  });

  test('platforms: Swift only where the hackathon allows it, and then whatever the plan', async () => {
    process.env.NEXT_PUBLIC_ALLOW_PERSISTENT_EXP = 'true';
    try {
      const h = await startedHackathon({ settings: { platforms: 'web' } });
      await joinAs(h, 'u1'); // free plan: no Swift of their own
      await signInAs('u1');
      expect(errorOf(await forHackathon(h, { platform: 'swift', backendType: 'none' }))).toBe('hackathon_platform');

      const { updateHackathon } = await import('./admin-actions');
      await updateHackathon(h.id, { settings: { platforms: 'swift' } });
      expect(errorOf(await forHackathon(h, { platform: 'sandboxed-web', backendType: 'none' }))).toBe('hackathon_platform');
      expect((await forHackathon(h, { platform: 'swift', backendType: 'none' })).headers.get('location')).toMatch(/\/workspace\//);
      // Outside the hackathon the plan still decides.
      expect(errorOf(await start({ platform: 'swift', backendType: 'none' }))).toBe('swift_requires_pro');

      const [project] = await db().select().from(projects);
      expect(project.platform).toBe('swift');
      const { swiftProjectForbidden } = await import('@/lib/swift-access');
      expect(await swiftProjectForbidden(project)).toBe(false);
      // Switching Swift off later doesn't break projects already started.
      await updateHackathon(h.id, { settings: { platforms: 'web' } });
      expect(await swiftProjectForbidden(project)).toBe(false);
      // A Swift project of their own, outside the hackathon, is still the plan's call.
      expect(await swiftProjectForbidden({ ...project, id: '00000000-0000-4000-8000-000000000001' })).toBe(true);
    } finally {
      delete process.env.NEXT_PUBLIC_ALLOW_PERSISTENT_EXP;
    }
  });

  test('the lineup model picked on the hackathon page is what the first thread runs', async () => {
    const h = await startedHackathon();
    const entry = await addModel(h.id, { label: 'Hackathon Sol' });
    await joinAs(h, 'u1');
    await signInAs('u1');
    await forHackathon(h, { backendType: 'none', hackathonModel: entry });
    const threads = await db().select().from(chatSessions);
    expect(threads).toHaveLength(1);
    expect(threads[0].model).toBe(`hk:${entry}`);
  });

  test('the projects API never makes a hackathon project', async () => {
    const h = await startedHackathon();
    await joinAs(h, 'u1');
    await signInAs('u1');
    const { POST } = await import('@/app/api/projects/route');
    const res = await callRoute(POST, { method: 'POST', path: '/api/projects', body: { name: 'Side thing', platform: 'sandboxed-web', backendType: 'none' } });
    expect(res.status).toBe(201);
    expect(await db().select().from(hackathonProjects)).toEqual([]);
  });
});

describe("the hackathon's simulator hosts", () => {
  const host = (name: string, over: Partial<SimHostInput> = {}) =>
    createSimHost(
      {
        name,
        controllerUrl: `https://${name}.test`,
        streamUrl: null,
        agentHostId: null,
        runtime: 'build-isolated',
        macosVersion: '26',
        hardwareModel: null,
        chip: null,
        ramGb: null,
        vmCapUnlocked: false,
        maxSessions: 2,
        scope: 'all',
        priority: 10,
        notes: null,
        ...over,
      },
      { serving: true, platformToken: null },
    );

  test('picked by the admin, an unsecured one only once confirmed, and used for its projects only', async () => {
    const h = await startedHackathon();
    const pub = await host('pub');
    const lab = await host('lab', { runtime: 'unsecure', scope: 'beta' });
    const { updateHackathon } = await import('./admin-actions');

    expect(await updateHackathon(h.id, { settings: { simHosts: [lab.id] } })).toMatchObject({ ok: false, status: 409 });
    expect(await updateHackathon(h.id, { settings: { simHosts: ['00000000-0000-4000-8000-000000000009'] } })).toMatchObject({ ok: false, status: 400 });
    expect(await updateHackathon(h.id, { settings: { simHosts: [lab.id] }, acknowledgeUnsecured: true })).toMatchObject({ ok: true });
    // Already confirmed: adding a secured host alongside it asks nothing more.
    expect(await updateHackathon(h.id, { settings: { simHosts: [lab.id, pub.id] } })).toMatchObject({ ok: true });

    await joinAs(h, 'u1');
    await signInAs('u1');
    await start({ hackathon: h.id, backendType: 'none' });
    await start({ backendType: 'none' }); // a personal project, mid-event
    const rows = await db().select().from(projects);
    const tagged = (await db().select().from(hackathonProjects))[0].projectId;
    const personal = rows.find((p) => p.id !== tagged)!;
    expect(await hackathonSimHostIds(tagged)).toEqual([lab.id, pub.id]);
    expect(await hackathonSimHostIds(personal.id)).toBeNull();

    // None picked: the usual hosts.
    await updateHackathon(h.id, { settings: { simHosts: [] } });
    expect(await hackathonSimHostIds(tagged)).toBeNull();
  });
});

describe("connecting the hackathon's Convex account", () => {
  const startRoute = () => import('@/app/api/oauth/convex/start/route');
  const callbackRoute = () => import('@/app/api/oauth/convex/callback/route');

  function mockToken() {
    const exchanged = vi.fn();
    server.use(
      http.post('https://api.convex.dev/oauth/token', () => {
        exchanged();
        return HttpResponse.json({ access_token: 'team:acme-jam|fresh-jwt' });
      }),
    );
    return exchanged;
  }

  test('only the admin can start it', async () => {
    const h = await draftHackathon();
    const { GET } = await startRoute();
    await signInAs('u1');
    expect((await callRoute(GET, { path: '/x', search: { hackathon: h.id } })).status).toBe(404);
    await signInAs('admin_1');
    const res = await callRoute(GET, { path: '/x', search: { hackathon: h.id, return_to: `/hackathon-admin/${h.id}?tab=settings` } });
    expect(res.status).toBe(200);
    expect((await readJson<{ authUrl: string }>(res)).authUrl).toContain('dashboard.convex.dev/oauth/authorize/team');
  });

  test("the token is stored on the hackathon, not on the admin's own account", async () => {
    const h = await draftHackathon();
    const exchanged = mockToken();
    await createUser({ id: 'admin_1', privateMetadata: { convexBackendPreference: 'platform' } });
    await signInAs('admin_1');
    const state = signConvexOAuthState({ userId: 'admin_1', returnTo: `/hackathon-admin/${h.id}?tab=settings`, ts: Date.now(), hackathonId: h.id });
    const { GET } = await callbackRoute();
    const res = await callRoute(GET, { path: '/api/oauth/convex/callback', search: { code: 'c', state } });

    const back = new URL(res.headers.get('location')!);
    expect(back.pathname).toBe(`/hackathon-admin/${h.id}`);
    expect(back.searchParams.get('tab')).toBe('settings');
    expect(back.searchParams.get('convex_connected')).toBe('1');
    expect(exchanged).toHaveBeenCalledOnce();
    expect(await getUserCredentials(hackathonPrincipal(h.id))).toMatchObject({ convexOAuthAccessToken: 'team:acme-jam|fresh-jwt', convexTeamId: 'acme-jam' });
    expect(await getUserCredentials('admin_1')).toMatchObject({ convexOAuthAccessToken: null, convexBackendPreference: 'platform' });
  });

  test('a hackathon state in the hands of anyone but the admin, or for a hackathon that is gone, is refused before any exchange', async () => {
    const h = await draftHackathon();
    const exchanged = mockToken();
    const { GET } = await callbackRoute();

    await signInAs('u1');
    const mine = signConvexOAuthState({ userId: 'u1', returnTo: '/', ts: Date.now(), hackathonId: h.id });
    let res = await callRoute(GET, { path: '/x', search: { code: 'c', state: mine } });
    expect(new URL(res.headers.get('location')!).searchParams.get('convex_error')).toBe('invalid_state');

    await signInAs('admin_1');
    const gone = signConvexOAuthState({ userId: 'admin_1', returnTo: '/', ts: Date.now(), hackathonId: '99999999-9999-4999-8999-999999999999' });
    res = await callRoute(GET, { path: '/x', search: { code: 'c', state: gone } });
    expect(new URL(res.headers.get('location')!).searchParams.get('convex_error')).toBe('invalid_state');
    expect(exchanged).not.toHaveBeenCalled();
    expect((await getUserCredentials('u1')).convexOAuthAccessToken).toBeNull();
  });
});
