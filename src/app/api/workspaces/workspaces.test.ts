/**
 * Workspaces: creating, sharing, permissions, creating projects in someone
 * else's workspace, moving projects, and leaving/removing/deleting.
 * See src/lib/workspaces.ts for the rules these pin down.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { projects, workspaceMembers, workspaces } from '@/db/schema';
import { createUser, signInAs } from '@/test/auth';
import { currentTestDb, setupTestDb } from '@/test/db';
import { addWorkspaceMember, createProject, createWorkspace } from '@/test/factories';
import { callRoute } from '@/test/route';
import { claimSandboxForCredential } from '@/lib/sandbox-credentials';
import { requireProjectAccess } from '@/lib/project-access';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_SHARING_ENABLED = 'true';
  process.env.NEXT_PUBLIC_ALLOW_PERSISTENT_EXP = 'true'; // Swift platform on
});

const purge = vi.hoisted(() => ({ fn: vi.fn(async (projectId: string) => { void projectId; return { stoppedAgents: 0 }; }) }));
vi.mock('@/lib/agent/opencode/setup', async (orig) => ({
  ...(await orig<typeof import('@/lib/agent/opencode/setup')>()),
  purgeOpenCodeCredentials: (projectId: string) => purge.fn(projectId),
}));
vi.mock('@/lib/email', async (orig) => ({
  ...(await orig<typeof import('@/lib/email')>()),
  sendEmail: vi.fn(async () => ({ ok: true })),
}));

setupTestDb();

const OWNER = 'user_owner';
const MEMBER = 'user_member';
const STRANGER = 'user_stranger';

const listRoute = () => import('./route');
const workspaceRoute = () => import('./[id]/route');
const membersRoute = () => import('./[id]/members/route');
const memberRoute = () => import('./[id]/members/[memberId]/route');
const projectsRoute = () => import('@/app/api/projects/route');
const projectRoute = () => import('@/app/api/projects/[id]/route');
const moveRoute = () => import('@/app/api/projects/[id]/move/route');
const sharingSettingsRoute = () => import('@/app/api/projects/[id]/sharing-settings/route');

const db = () => currentTestDb();
async function project(id: string) {
  const [row] = await db().select().from(projects).where(eq(projects.id, id));
  return row;
}

beforeEach(() => {
  purge.fn.mockReset();
  purge.fn.mockImplementation(async () => ({ stoppedAgents: 0 }));
});

describe('creating and listing', () => {
  test('a new user has only Default; a created workspace follows it', async () => {
    await signInAs(OWNER);
    const { GET, POST } = await listRoute();
    let res = await callRoute(GET, {});
    let body = await res.json();
    expect(body.workspaces.map((w: { id: string; name: string }) => [w.id, w.name])).toEqual([['default', 'Default']]);

    res = await callRoute(POST, { method: 'POST', body: { name: '  Acme   Studio ' } });
    expect(res.status).toBe(201);
    res = await callRoute(GET, {});
    body = await res.json();
    expect(body.workspaces.map((w: { name: string }) => w.name)).toEqual(['Default', 'Acme Studio']);
    expect(body.workspaces[1]).toMatchObject({ role: 'owner', canCreate: true, isDefault: false });
  });

  test.each(['', '   ', 'default', 'DEFAULT', 42])('refuses the name %j', async (name) => {
    await signInAs(OWNER);
    const { POST } = await listRoute();
    const res = await callRoute(POST, { method: 'POST', body: { name } });
    expect(res.status).toBe(400);
  });

  test('a workspace shared with you is listed with its owner', async () => {
    await createUser({ id: OWNER, name: 'Sam Owner' });
    const ws = await createWorkspace({ ownerId: OWNER, name: 'Client' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { GET } = await listRoute();
    const body = await (await callRoute(GET, {})).json();
    expect(body.workspaces).toHaveLength(2);
    expect(body.workspaces[1]).toMatchObject({ id: ws.id, role: 'editor', canCreate: true, ownerName: 'Sam Owner' });
  });
});

describe('only the owner manages a workspace', () => {
  test('members and strangers cannot rename, change permissions or delete', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    const { PATCH, DELETE } = await workspaceRoute();
    for (const who of [MEMBER, STRANGER]) {
      await signInAs(who);
      expect((await callRoute(PATCH, { method: 'PATCH', params: { id: ws.id }, body: { name: 'Mine now', editorsCanPush: true } })).status).toBe(404);
      expect((await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id } })).status).toBe(404);
    }
    const [row] = await db().select().from(workspaces).where(eq(workspaces.id, ws.id));
    expect(row).toMatchObject({ name: 'Team', editorsCanPush: false });
  });

  test('members cannot invite', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER, { plan: 'pro' });
    const { POST } = await membersRoute();
    const res = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'friend@example.test' } });
    expect(res.status).toBe(404);
  });
});

describe('sharing a workspace', () => {
  test('needs Pro or Max', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await signInAs(OWNER);
    const { POST } = await membersRoute();
    const res = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'x@example.test' } });
    expect(res.status).toBe(402);
  });

  test('marks the workspace and every project in it shared before the member is added', async () => {
    await createUser({ id: MEMBER, email: 'member@example.test' });
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id });
    const elsewhere = await createProject({ userId: OWNER });
    await signInAs(OWNER, { plan: 'pro' });
    const { POST } = await membersRoute();
    const res = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'Member@Example.test' } });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('active');

    const [w] = await db().select().from(workspaces).where(eq(workspaces.id, ws.id));
    expect(w.sharedAt).not.toBeNull();
    expect((await project(p.id)).sharedAt).not.toBeNull();
    expect((await project(elsewhere.id)).sharedAt).toBeNull();
    const [m] = await db().select().from(workspaceMembers).where(eq(workspaceMembers.workspaceId, ws.id));
    expect(m).toMatchObject({ userId: MEMBER, status: 'active', invitedEmail: 'member@example.test' });
  });

  test('a duplicate invite is a 409', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await signInAs(OWNER, { plan: 'pro' });
    const { POST } = await membersRoute();
    const first = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'new@example.test' } });
    expect((await first.json()).status).toBe('pending');
    const again = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'new@example.test' } });
    expect(again.status).toBe(409);
  });

  test('a pending invite is claimed when the invitee opens their projects', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, name: 'Team app' });
    await addWorkspaceMember(ws.id, null as unknown as string, { userId: null, status: 'pending', invitedEmail: 'later@example.test', acceptedAt: null });
    await createUser({ id: 'user_later', email: 'later@example.test' });
    await signInAs('user_later');
    const { GET } = await projectsRoute();
    const list = await (await callRoute(GET, {})).json();
    expect(list.map((x: { id: string }) => x.id)).toEqual([p.id]);
  });

  test('members see emails only if they are the owner', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await addWorkspaceMember(ws.id, 'user_other');
    await addWorkspaceMember(ws.id, 'user_pending', { userId: null, status: 'pending', invitedEmail: 'pending@example.test', acceptedAt: null });
    const { GET } = await membersRoute();

    await signInAs(MEMBER);
    const asMember = await (await callRoute(GET, { params: { id: ws.id } })).json();
    expect(asMember.members).toHaveLength(2);
    expect(asMember.members.every((m: { email: string | null }) => m.email === null)).toBe(true);

    await signInAs(OWNER);
    const asOwner = await (await callRoute(GET, { params: { id: ws.id } })).json();
    expect(asOwner.members).toHaveLength(3);
    expect(asOwner.members.map((m: { email: string }) => m.email)).toContain('pending@example.test');
  });
});

describe('access to projects through a workspace', () => {
  test('members open every project in it as editors; others get nothing', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const inside = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    const outside = await createProject({ userId: OWNER, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);

    expect((await requireProjectAccess(inside.id, MEMBER))?.role).toBe('editor');
    expect(await requireProjectAccess(inside.id, MEMBER, 'owner')).toBeNull();
    expect(await requireProjectAccess(outside.id, MEMBER)).toBeNull();
    expect(await requireProjectAccess(inside.id, STRANGER)).toBeNull();

    await signInAs(MEMBER);
    const { GET } = await projectsRoute();
    const list = await (await callRoute(GET, {})).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: inside.id, shared: true, workspaceKey: ws.id });
  });

  test('pending and revoked members get nothing', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER, { status: 'revoked', revokedAt: new Date() });
    await addWorkspaceMember(ws.id, 'user_pending', { status: 'pending', invitedEmail: 'p@example.test' });
    expect(await requireProjectAccess(p.id, MEMBER)).toBeNull();
    expect(await requireProjectAccess(p.id, 'user_pending')).toBeNull();
  });

  test("a member's first visit purges a project whose sandbox may hold the owner's sign-in", async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'present' });
    await addWorkspaceMember(ws.id, MEMBER);
    expect((await requireProjectAccess(p.id, MEMBER))?.role).toBe('editor');
    expect(purge.fn).toHaveBeenCalledWith(p.id);
    expect((await project(p.id)).sandboxCredentials).toBe('none');
  });

  test('no access when that purge fails', async () => {
    purge.fn.mockRejectedValue(new Error('sandbox unreachable'));
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'present' });
    await addWorkspaceMember(ws.id, MEMBER);
    expect(await requireProjectAccess(p.id, MEMBER)).toBeNull();
  });

  test('membership of a workspace never reaches a project owned by someone else', async () => {
    // Invariant guard: a project row pointing at a workspace whose owner
    // isn't the project's owner must not admit that workspace's members.
    const ws = await createWorkspace({ ownerId: MEMBER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, STRANGER);
    expect(await requireProjectAccess(p.id, STRANGER)).toBeNull();
  });
});

describe('workspace-wide permissions', () => {
  test("replace the project's own switches, for owner and editors alike", async () => {
    const ws = await createWorkspace({ ownerId: OWNER, editorsCanPush: true, editorsManageBackend: true });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none', editorsCanPush: false, shareOwnerOauth: true });
    await addWorkspaceMember(ws.id, MEMBER);
    for (const who of [OWNER, MEMBER]) {
      const access = await requireProjectAccess(p.id, who);
      expect(access?.project).toMatchObject({ editorsCanPush: true, editorsManageBackend: true, shareOwnerCredits: false, shareOwnerOauth: false });
    }
  });

  test('a project in a workspace refuses its own share-switch changes', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id });
    await signInAs(OWNER);
    const { PATCH } = await sharingSettingsRoute();
    const res = await callRoute(PATCH, { method: 'PATCH', params: { id: p.id }, body: { editorsCanPush: true } });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('managed_by_workspace');
  });

  test('the owner changes them on the workspace', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(OWNER);
    const { PATCH } = await workspaceRoute();
    const res = await callRoute(PATCH, { method: 'PATCH', params: { id: ws.id }, body: { editorsCanPush: true, name: 'Renamed' } });
    expect(res.status).toBe(200);
    expect((await requireProjectAccess(p.id, MEMBER))?.project.editorsCanPush).toBe(true);
    // Copied onto the project too, for code that reads the row directly
    // (an older deployment still serving during a rollout).
    expect(await project(p.id)).toMatchObject({ editorsCanPush: true, editorsManageBackend: false });
  });

  test('a project entering a workspace takes its switches; one created there starts with them', async () => {
    const ws = await createWorkspace({ ownerId: OWNER, editorsManageBackend: false, editorsCanPush: true });
    const p = await createProject({ userId: OWNER, editorsManageBackend: true, shareOwnerOauth: true });
    await signInAs(OWNER);
    const { POST } = await moveRoute();
    expect((await callRoute(POST, { method: 'POST', params: { id: p.id }, body: { workspaceId: ws.id } })).status).toBe(200);
    expect(await project(p.id)).toMatchObject({ editorsManageBackend: false, editorsCanPush: true, shareOwnerOauth: false });

    const create = (await projectsRoute()).POST;
    const res = await callRoute(create, { method: 'POST', path: '/api/projects', body: { name: 'x', platform: 'sandboxed-web', backendType: 'none', workspaceId: ws.id } });
    expect(await project((await res.json()).id)).toMatchObject({ editorsCanPush: true, editorsManageBackend: false });
  });
});

describe("creating a project in someone else's workspace", () => {
  async function setup(wsOverrides: Partial<typeof workspaces.$inferInsert> = {}) {
    const ws = await createWorkspace({ ownerId: OWNER, ...wsOverrides });
    await addWorkspaceMember(ws.id, MEMBER);
    await createUser({ id: OWNER, plan: 'pro' });
    await signInAs(MEMBER);
    return ws;
  }
  const create = async (body: Record<string, unknown>) => {
    const { POST } = await projectsRoute();
    return callRoute(POST, { method: 'POST', path: '/api/projects', body: { name: 'Team app', platform: 'sandboxed-web', backendType: 'none', ...body } });
  };

  test("is owned by the workspace's owner, shared from birth, and records its creator", async () => {
    const ws = await setup();
    const res = await create({ workspaceId: ws.id });
    expect(res.status).toBe(201);
    const created = await res.json();
    const row = await project(created.id);
    expect(row).toMatchObject({ userId: OWNER, workspaceId: ws.id, createdBy: MEMBER, sandboxCredentials: 'none' });
    expect(row.sharedAt).not.toBeNull();
    expect((await requireProjectAccess(row.id, MEMBER))?.role).toBe('editor');
  });

  test('is refused when the owner has turned off member creation', async () => {
    const ws = await setup({ membersCanCreate: false });
    const res = await create({ workspaceId: ws.id });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('workspace_create_not_allowed');
  });

  test("counts against the owner's plan, not the member's", async () => {
    const ws = await createWorkspace({ ownerId: 'user_free_owner' });
    await createUser({ id: 'user_free_owner' });
    for (let i = 0; i < 3; i++) await createProject({ userId: 'user_free_owner' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER, { plan: 'max' });
    const res = await create({ workspaceId: ws.id });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('workspace_owner_limit');
  });

  test("can't use the member's own Convex account", async () => {
    const ws = await setup();
    const res = await create({ workspaceId: ws.id, backendType: 'user' });
    expect(res.status).toBe(403);
  });

  test("is refused in a workspace you don't belong to", async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await signInAs(STRANGER);
    const res = await create({ workspaceId: ws.id });
    expect(res.status).toBe(404);
    expect(await db().select().from(projects)).toHaveLength(0);
  });

  test('no workspace means your own Default', async () => {
    await signInAs(MEMBER);
    for (const workspaceId of [undefined, null, 'default']) {
      const res = await create({ workspaceId });
      expect(res.status).toBe(201);
      expect(await project((await res.json()).id)).toMatchObject({ userId: MEMBER, workspaceId: null, createdBy: MEMBER, sharedAt: null });
    }
  });
});

describe('moving projects', () => {
  const move = async (id: string, workspaceId: unknown) => {
    const { POST } = await moveRoute();
    return callRoute(POST, { method: 'POST', params: { id }, body: { workspaceId } });
  };

  test('between your own workspaces, and back to Default', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, sandboxCredentials: 'present' });
    await signInAs(OWNER);
    expect((await move(p.id, ws.id)).status).toBe(200);
    expect((await project(p.id)).workspaceId).toBe(ws.id);
    // An unshared workspace doesn't share the project.
    expect(purge.fn).not.toHaveBeenCalled();
    expect((await project(p.id)).sharedAt).toBeNull();
    expect((await move(p.id, 'default')).status).toBe(200);
    expect((await project(p.id)).workspaceId).toBeNull();
  });

  test('into a shared workspace secures the sandbox first', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    const p = await createProject({ userId: OWNER, sandboxCredentials: 'present' });
    await signInAs(OWNER);
    expect((await move(p.id, ws.id)).status).toBe(200);
    expect(purge.fn).toHaveBeenCalledWith(p.id);
    expect(await project(p.id)).toMatchObject({ workspaceId: ws.id, sandboxCredentials: 'none' });
    expect((await project(p.id)).sharedAt).not.toBeNull();
  });

  test('stays put when securing fails', async () => {
    purge.fn.mockRejectedValue(new Error('sandbox unreachable'));
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    const p = await createProject({ userId: OWNER, sandboxCredentials: 'present' });
    await signInAs(OWNER);
    expect((await move(p.id, ws.id)).status).toBe(503);
    expect((await project(p.id)).workspaceId).toBeNull();
  });

  test("never into a workspace someone else owns, even one shared with you", async () => {
    const theirs = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(theirs.id, MEMBER);
    const mine = await createProject({ userId: MEMBER });
    await signInAs(MEMBER);
    const res = await move(mine.id, theirs.id);
    expect(res.status).toBe(403);
    expect((await project(mine.id)).workspaceId).toBeNull();
  });

  test('only the owner moves a project', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const other = await createWorkspace({ ownerId: OWNER, name: 'Other' });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    expect((await move(p.id, other.id)).status).toBe(404);
    expect((await move(p.id, 'default')).status).toBe(404);
    expect((await project(p.id)).workspaceId).toBe(ws.id);
  });

  test.each([['not-a-uuid'], ['00000000-0000-4000-8000-000000000000']])('unknown destination %s', async (dest) => {
    const p = await createProject({ userId: OWNER });
    await signInAs(OWNER);
    expect((await move(p.id, dest)).status).toBeGreaterThanOrEqual(400);
  });
});

describe('leaving, removing and deleting', () => {
  test('a removed member loses access to every project in the workspace', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    const m = await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(OWNER);
    const { DELETE } = await memberRoute();
    expect((await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id, memberId: m.id } })).status).toBe(200);
    expect(await requireProjectAccess(p.id, MEMBER)).toBeNull();
  });

  test('a member can leave, but not remove anyone else', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const me = await addWorkspaceMember(ws.id, MEMBER);
    const other = await addWorkspaceMember(ws.id, 'user_other');
    await signInAs(MEMBER);
    const { DELETE } = await memberRoute();
    expect((await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id, memberId: other.id } })).status).toBe(404);
    const res = await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id, memberId: me.id } });
    expect(await res.json()).toMatchObject({ ok: true, left: true });
  });

  test("deleting a workspace sends its projects to the owner's Default and shuts members out", async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(OWNER);
    const { DELETE } = await workspaceRoute();
    const res = await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id } });
    expect(await res.json()).toMatchObject({ ok: true, movedToDefault: 1 });
    const row = await project(p.id);
    expect(row.workspaceId).toBeNull();
    expect(row.sharedAt).not.toBeNull(); // sticky
    expect(await requireProjectAccess(p.id, MEMBER)).toBeNull();
    expect(await db().select().from(workspaceMembers)).toHaveLength(0);
  });
});

describe('personal credentials and shared workspaces', () => {
  test('no credential claim on a project whose workspace is shared, even before the project is marked', async () => {
    // markWorkspaceShared marks the workspace, then its projects: a claim in
    // between must already lose.
    const ws = await createWorkspace({ ownerId: OWNER, sharedAt: new Date() });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id });
    expect((await project(p.id)).sharedAt).toBeNull();
    expect(await claimSandboxForCredential(p.id)).toBe('shared');
  });

  test('a project in an unshared workspace can still be claimed', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id });
    expect(await claimSandboxForCredential(p.id)).toMatchObject({ until: expect.any(Date) });
  });
});

describe('the editor sees the workspace', () => {
  test("GET /api/projects/[id] works for a workspace member", async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { GET } = await projectRoute();
    const res = await callRoute(GET, { params: { id: p.id } });
    expect(res.status).toBe(200);
  });
});

describe('the landing page creation path (/start)', () => {
  const start = async (query: Record<string, string>) => {
    const { GET } = await import('@/app/start/route');
    const qs = new URLSearchParams({ platform: 'sandboxed-web', backendType: 'none', name: 'Team app', ...query });
    return callRoute(GET, { path: `/start?${qs}` });
  };

  test("a member's project lands in the owner's workspace, owned by the owner", async () => {
    await createUser({ id: OWNER, plan: 'pro' });
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const res = await start({ workspaceId: ws.id });
    expect(res.status).toBeGreaterThanOrEqual(300);
    expect(res.headers.get('location')).toMatch(/\/workspace\//);
    const [row] = await db().select().from(projects);
    expect(row).toMatchObject({ userId: OWNER, workspaceId: ws.id, createdBy: MEMBER });
    expect(row.sharedAt).not.toBeNull();
  });

  test("an owner whose account is gone: sent back, nothing created", async () => {
    const ws = await createWorkspace({ ownerId: 'user_deleted' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const res = await start({ workspaceId: ws.id });
    expect(res.headers.get('location')).toContain('error=');
    expect(await db().select().from(projects)).toHaveLength(0);
  });

  test('a cross-site request naming a workspace is refused', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { GET } = await import('@/app/start/route');
    const qs = new URLSearchParams({ platform: 'sandboxed-web', backendType: 'none', workspaceId: ws.id });
    for (const site of ['cross-site', 'same-site']) {
      const res = await callRoute(GET, { path: `/start?${qs}`, headers: { 'sec-fetch-site': site } });
      expect(res.headers.get('location')).toContain('error=workspace_cross_site');
    }
    expect(await db().select().from(projects)).toHaveLength(0);
  });

  test.each(['same-origin', 'none'])('Sec-Fetch-Site %s (the landing page, a typed URL) is accepted', async (site) => {
    await createUser({ id: OWNER, plan: 'pro' });
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { GET } = await import('@/app/start/route');
    const qs = new URLSearchParams({ platform: 'sandboxed-web', backendType: 'none', name: 'x', workspaceId: ws.id });
    const res = await callRoute(GET, { path: `/start?${qs}`, headers: { 'sec-fetch-site': site } });
    expect(res.headers.get('location')).toMatch(/\/workspace\//);
    expect(await db().select().from(projects)).toHaveLength(1);
  });

  test("a member asking for Swift on a free owner's plan hears about the owner's plan", async () => {
    await createUser({ id: OWNER });
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER, { plan: 'max' });
    const res = await start({ workspaceId: ws.id, platform: 'swift' });
    expect(res.headers.get('location')).toContain('error=workspace_owner_swift_requires_pro');
  });

  test('a stranger is sent back with an error and nothing is created', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await signInAs(STRANGER);
    const res = await start({ workspaceId: ws.id });
    expect(res.headers.get('location')).toContain('error=workspace_not_found');
    expect(await db().select().from(projects)).toHaveLength(0);
  });

  test("a member can't ask for their own Convex account", async () => {
    await createUser({ id: OWNER, plan: 'pro' });
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const res = await start({ workspaceId: ws.id, backendType: 'user' });
    expect(res.headers.get('location')).toContain('error=workspace_byoc_owner_only');
    expect(await db().select().from(projects)).toHaveLength(0);
  });
});


describe('round 1 review fixes', () => {
  test("editors don't see emails or pending invites on a project's share sheet", async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, sandboxCredentials: 'none' });
    await addWorkspaceMember(ws.id, MEMBER);
    const { addMember } = await import('@/test/factories');
    await addMember(p.id, 'user_contractor', { invitedEmail: 'contractor@example.test' });
    await addMember(p.id, 'user_pending', { userId: null, status: 'pending', invitedEmail: 'pending@example.test', acceptedAt: null });
    const { GET } = await import('@/app/api/projects/[id]/members/route');

    await signInAs(MEMBER);
    const asEditor = await (await callRoute(GET, { params: { id: p.id } })).json();
    expect(asEditor.members).toHaveLength(1);
    expect(asEditor.members[0].email).toBeNull();
    expect(JSON.stringify(asEditor)).not.toContain('@example.test');
    expect(asEditor.workspace).toMatchObject({ id: ws.id, memberCount: 1 });

    await signInAs(OWNER);
    const asOwner = await (await callRoute(GET, { params: { id: p.id } })).json();
    expect(asOwner.members.map((m: { email: string }) => m.email).sort()).toEqual(['contractor@example.test', 'pending@example.test']);
  });

  test("you can't invite yourself by another of your addresses", async () => {
    const { addEmail } = await import('@/test/auth');
    const ws = await createWorkspace({ ownerId: OWNER });
    await signInAs(OWNER, { plan: 'pro' });
    await addEmail(OWNER, 'me-too@example.test');
    const { POST } = await membersRoute();
    const res = await callRoute(POST, { method: 'POST', params: { id: ws.id }, body: { email: 'me-too@example.test' } });
    expect(res.status).toBe(400);
    expect(await db().select().from(workspaceMembers)).toHaveLength(0);
    const [w] = await db().select().from(workspaces).where(eq(workspaces.id, ws.id));
    expect(w.sharedAt).toBeNull();
  });

  test('the workspace list claims pending invites itself', async () => {
    const ws = await createWorkspace({ ownerId: OWNER, name: 'Invited' });
    await addWorkspaceMember(ws.id, null as unknown as string, { userId: null, status: 'pending', invitedEmail: 'fresh@example.test', acceptedAt: null });
    await createUser({ id: 'user_fresh', email: 'fresh@example.test' });
    await signInAs('user_fresh');
    const { GET } = await listRoute();
    const body = await (await callRoute(GET, {})).json();
    expect(body.workspaces.map((w: { name: string }) => w.name)).toEqual(['Default', 'Invited']);
  });

  test("a shared workspace reports what can be created in it on the owner's plan", async () => {
    await createUser({ id: OWNER, plan: 'pro' });
    const ws = await createWorkspace({ ownerId: OWNER });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { GET } = await listRoute();
    const body = await (await callRoute(GET, {})).json();
    expect(body.workspaces[0].creation).toBeNull();
    expect(body.workspaces[1].creation).toMatchObject({ muhkoo: false });
    expect(typeof body.workspaces[1].creation.swift).toBe('boolean');
  });

  test("an owner's view says whether a workspace has ever been shared", async () => {
    const quiet = await createWorkspace({ ownerId: OWNER, name: 'Quiet' });
    const shared = await createWorkspace({ ownerId: OWNER, name: 'Shared' });
    await addWorkspaceMember(shared.id, MEMBER);
    await signInAs(OWNER);
    const { GET } = await listRoute();
    const body = await (await callRoute(GET, {})).json();
    const byId = Object.fromEntries(body.workspaces.map((w: { id: string; everShared: boolean }) => [w.id, w.everShared]));
    expect(byId[quiet.id]).toBe(false);
    expect(byId[shared.id]).toBe(true);
  });

  test("parallel member creates can't push the owner past their project limit", async () => {
    const ws = await createWorkspace({ ownerId: 'user_free_owner' });
    await createUser({ id: 'user_free_owner' });
    await createProject({ userId: 'user_free_owner' });
    await createProject({ userId: 'user_free_owner' });
    await addWorkspaceMember(ws.id, MEMBER);
    await signInAs(MEMBER);
    const { POST } = await projectsRoute();
    await Promise.all(
      Array.from({ length: 5 }, () =>
        callRoute(POST, { method: 'POST', path: '/api/projects', body: { name: 'x', platform: 'sandboxed-web', backendType: 'none', workspaceId: ws.id } }),
      ),
    );
    const owned = (await db().select().from(projects)).filter((p) => p.userId === 'user_free_owner');
    expect(owned.length).toBeLessThanOrEqual(3);
  });

  test('the owner sees who created a project even when they belong to nothing else', async () => {
    await createUser({ id: MEMBER, name: 'Maya Lindholm' });
    const ws = await createWorkspace({ ownerId: OWNER });
    await createProject({ userId: OWNER, workspaceId: ws.id, createdBy: MEMBER });
    await signInAs(OWNER);
    const { GET } = await projectsRoute();
    const list = await (await callRoute(GET, {})).json();
    expect(list[0].createdByName).toBe('Maya Lindholm');
  });
});


describe('round 2 review fixes', () => {
  const move = async (id: string, workspaceId: unknown) => {
    const { POST } = await moveRoute();
    return callRoute(POST, { method: 'POST', params: { id }, body: { workspaceId } });
  };

  test("a project moved back to Default doesn't keep the workspace's permissions", async () => {
    const ws = await createWorkspace({ ownerId: OWNER, editorsCanPush: true, editorsManageBackend: true, shareOwnerCredits: true });
    const p = await createProject({ userId: OWNER });
    await signInAs(OWNER);
    expect((await move(p.id, ws.id)).status).toBe(200);
    expect(await project(p.id)).toMatchObject({ editorsCanPush: true, editorsManageBackend: true });
    expect((await move(p.id, 'default')).status).toBe(200);
    expect(await project(p.id)).toMatchObject({ editorsCanPush: false, editorsManageBackend: false, shareOwnerCredits: false, shareOwnerOauth: false });
  });

  test("deleting a workspace doesn't leave its permissions on its projects", async () => {
    const ws = await createWorkspace({ ownerId: OWNER, editorsCanPush: true, editorsManageBackend: true });
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, editorsCanPush: true, editorsManageBackend: true });
    await signInAs(OWNER);
    const { DELETE } = await workspaceRoute();
    await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id } });
    expect(await project(p.id)).toMatchObject({ workspaceId: null, editorsCanPush: false, editorsManageBackend: false });
  });

  test('a re-sync copies the current workspace switches onto a project that missed a change', async () => {
    const { resyncWorkspaceSwitches } = await import('@/lib/workspaces');
    const ws = await createWorkspace({ ownerId: OWNER, editorsManageBackend: false });
    // As if inserted with values read just before a switch change committed.
    const p = await createProject({ userId: OWNER, workspaceId: ws.id, editorsManageBackend: true });
    await resyncWorkspaceSwitches(p.id);
    expect((await project(p.id)).editorsManageBackend).toBe(false);
  });
});


describe('round 3 review fixes', () => {
  test('the database refuses to delete a workspace that still has projects', async () => {
    const ws = await createWorkspace({ ownerId: OWNER });
    await createProject({ userId: OWNER, workspaceId: ws.id });
    await expect(db().delete(workspaces).where(eq(workspaces.id, ws.id))).rejects.toThrow();
  });

  test('so a project arriving mid-delete never reaches Default with the workspace permissions on', async () => {
    const ws = await createWorkspace({ ownerId: OWNER, editorsCanPush: true, shareOwnerCredits: true });
    await signInAs(OWNER);
    const { DELETE } = await workspaceRoute();
    // A project arrives right after the route's first "move projects out"
    // statement, just before its delete runs.
    const realDb = (await import('@/db')).getDb();
    const original = realDb.delete.bind(realDb);
    let first = true;
    const spy = vi.spyOn(realDb, 'delete').mockImplementation(((table: Parameters<typeof original>[0]) => {
      const query = original(table);
      if (!first) return query;
      first = false;
      return {
        where: async (...args: Parameters<typeof query.where>) => {
          await createProject({ userId: OWNER, workspaceId: ws.id, editorsCanPush: true, shareOwnerCredits: true, name: 'late' });
          return query.where(...args);
        },
      };
    }) as never);
    const res = await callRoute(DELETE, { method: 'DELETE', params: { id: ws.id } });
    spy.mockRestore();
    expect(res.status).toBe(200);
    const late = (await db().select().from(projects)).find((p) => p.name === 'late')!;
    expect(late).toMatchObject({ workspaceId: null, editorsCanPush: false, shareOwnerCredits: false });
    expect(await db().select().from(workspaces)).toHaveLength(0);
  });
});

describe('round 4 review fixes', () => {
  test('writing a project into a workspace that no longer exists is recognised', async () => {
    const { isWorkspaceReferenceError } = await import('@/lib/workspaces');
    const err = await createProject({ userId: OWNER, workspaceId: '00000000-0000-4000-8000-0000000000aa' }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).not.toBeNull();
    expect(isWorkspaceReferenceError(err)).toBe(true);
    expect(isWorkspaceReferenceError(new Error('something else'))).toBe(false);
  });
});
