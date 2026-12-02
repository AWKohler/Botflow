/**
 * Creating a project while a hackathon's clock runs: it becomes the
 * hackathon's, and when the hackathon brings its own Convex sign-in its
 * database is created there. Plus connecting that Convex account, which only
 * the admin can do and which never lands on a person's own account.
 */
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { hackathonProjects, projects } from '@/db/schema';
import { signConvexOAuthState } from '@/lib/convex-oauth-state';
import { getUserCredentials, setUserCredentials } from '@/lib/user-credentials';
import { createUser, signInAs } from '@/test/auth';
import { currentTestDb, setupTestDb } from '@/test/db';
import { control, draftHackathon, joinAs, openHackathon, startedHackathon } from '@/test/hackathon';
import { server } from '@/test/network';
import { callRoute, readJson } from '@/test/route';
import { convexOAuthTokenForProject } from './convex';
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

describe('/start during a hackathon', () => {
  test("a contestant's new project is the hackathon's; the same person's project before the start is not", async () => {
    const h = await openHackathon();
    await joinAs(h, 'u1');
    await signInAs('u1');
    expect((await start({ backendType: 'none' })).headers.get('location')).toMatch(/\/workspace\//);
    expect(await db().select().from(hackathonProjects)).toEqual([]);

    await control(h.id, { action: 'start' });
    const res = await start({ backendType: 'none' });
    expect(res.headers.get('location')).toMatch(/\/workspace\//);
    const tagged = await db().select().from(hackathonProjects);
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toMatchObject({ hackathonId: h.id, userId: 'u1' });
  });

  test('someone who is not a contestant creates an ordinary project', async () => {
    await startedHackathon();
    await signInAs('stranger');
    await start({ backendType: 'none' });
    expect(await db().select().from(projects)).toHaveLength(1);
    expect(await db().select().from(hackathonProjects)).toEqual([]);
  });

  test("with the hackathon's Convex account, a free contestant gets a database there without connecting anything", async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await joinAs(h, 'u1'); // free plan, no Convex connection of their own
    const calls = mockConvexCreate();
    await signInAs('u1');

    const res = await start();
    expect(res.headers.get('location')).toMatch(/\/workspace\/.*backendType=user/);
    expect(calls).toHaveLength(1);
    expect(calls[0].authorization).toBe('Bearer team:acme-jam|hackathon-jwt');
    expect(calls[0].body).toMatchObject({ team: 'acme-jam' });

    const [project] = await db().select().from(projects);
    expect(project).toMatchObject({
      userId: 'u1',
      backendType: 'user',
      userConvexUrl: 'https://happy-otter-1.convex.cloud',
      userConvexDeployKey: 'prod:happy-otter-1|admin-key',
      convexDeploymentId: 'happy-otter-1',
    });
    // Nothing was written to the contestant's own connections.
    expect((await getUserCredentials('u1')).convexOAuthAccessToken).toBeNull();
    // Later Convex steps on that project (auth setup) find the hackathon's token.
    expect(await convexOAuthTokenForProject(project.id, 'u1')).toBe('team:acme-jam|hackathon-jwt');
  });

  test('a leftover "no backend" preference is not a request for none; the landing page asks for the hackathon\'s by name', async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await createUser({ id: 'u1', privateMetadata: { convexBackendPreference: 'none' } });
    await joinAs(h, 'u1');
    const calls = mockConvexCreate();
    await signInAs('u1');

    await start();
    await start({ backendType: 'hackathon' });
    expect(calls).toHaveLength(2);
    expect((await db().select().from(projects)).map((p) => p.backendType)).toEqual(['user', 'user']);
  });

  test('asking for no backend still wins; with the mode off the usual rules apply', async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await joinAs(h, 'u1');
    const calls = mockConvexCreate();
    await signInAs('u1');

    await start({ backendType: 'none' });
    expect((await db().select().from(projects))[0].backendType).toBe('none');

    const { updateHackathon } = await import('./admin-actions');
    await updateHackathon(h.id, { settings: { convexMode: 'byoc' } });
    await start();
    // A free plan with no Convex of its own: no backend, as outside a hackathon.
    expect((await db().select().from(projects)).map((p) => p.backendType).sort()).toEqual(['none', 'none']);
    expect(calls).toHaveLength(0);
  });

  test("a contestant with their own Convex connected and chosen keeps using it", async () => {
    const h = await startedHackathon({ settings: { convexMode: 'hackathon' } });
    await setUserCredentials(hackathonPrincipal(h.id), { convexOAuthAccessToken: 'team:acme-jam|hackathon-jwt' });
    await createUser({ id: 'u1', privateMetadata: { convexOAuthAccessToken: 'team:mine|own-jwt', convexBackendPreference: 'user', convexTeamId: 'mine' } });
    await joinAs(h, 'u1');
    const calls = mockConvexCreate();
    await signInAs('u1');
    await start();
    expect(calls[0].authorization).toBe('Bearer team:mine|own-jwt');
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
