/**
 * GET  /api/workspaces/[id]/members — who has access (owner + members).
 * POST /api/workspaces/[id]/members — owner invites by email (Pro/Max,
 *      SHARING_ENABLED). Existing verified users are added at once; other
 *      emails become pending rows claimed at signup — the same lifecycle as
 *      project invites (src/lib/sharing.ts).
 *
 * Sharing a workspace marks it and every project in it shared before the
 * member row exists (markWorkspaceShared). Each project's sandbox is then
 * purged on a member's first request to it (requireProjectAccess), so no
 * owner credential is ever reachable by a member.
 */
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { auth, identityClient } from '@/lib/auth/server';
import { getDb } from '@/db';
import { workspaceMembers } from '@/db/schema';
import { SHARING_ENABLED } from '@/lib/feature-flags';
import { getUserTier } from '@/lib/tier';
import { getEmailForClerkUser } from '@/lib/email';
import { getUserCredentials } from '@/lib/user-credentials';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { findClerkUserByVerifiedEmail, inviteExpired, normalizeEmail, sendWorkspaceInviteEmail } from '@/lib/sharing';
import { getWorkspaceAccess, liveWorkspaceMembers, markWorkspaceShared, workspaceProjectIds } from '@/lib/workspaces';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!SHARING_ENABLED) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const access = await getWorkspaceAccess(id, userId);
  if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const isOwner = access.role === 'owner';

  const rows = await getDb().select().from(workspaceMembers).where(eq(workspaceMembers.workspaceId, id));
  // Members see who else is in, but only the owner sees pending invites and
  // email addresses.
  const live = liveWorkspaceMembers(rows).filter((m) => isOwner || m.status === 'active');

  const ids = [...new Set([access.workspace.ownerId, ...live.map((m) => m.userId).filter((v): v is string => Boolean(v))])];
  const identity = new Map<string, { name: string; imageUrl?: string }>();
  try {
    const client = await identityClient();
    const { data } = await client.users.getUserList({ userId: ids, limit: 100 });
    for (const u of data) {
      identity.set(u.id, {
        name: u.fullName ?? u.firstName ?? (isOwner ? u.primaryEmailAddress?.emailAddress : undefined) ?? 'Member',
        imageUrl: u.imageUrl,
      });
    }
  } catch {
    // Names are decoration.
  }

  return NextResponse.json({
    role: access.role,
    workspace: {
      id: access.workspace.id,
      name: access.workspace.name,
      membersCanCreate: access.workspace.membersCanCreate,
      editorsCanPush: access.workspace.editorsCanPush,
      editorsManageBackend: access.workspace.editorsManageBackend,
      shareOwnerCredits: access.workspace.shareOwnerCredits,
      projectCount: (await workspaceProjectIds(id)).length,
    },
    owner: {
      userId: access.workspace.ownerId,
      name: identity.get(access.workspace.ownerId)?.name ?? 'Owner',
      imageUrl: identity.get(access.workspace.ownerId)?.imageUrl,
    },
    chatgptOffOnShare:
      isOwner &&
      access.workspace.sharedAt == null &&
      Boolean((await getUserCredentials(userId)).codexOAuthAccessToken),
    members: live.map((m) => ({
      id: m.id,
      userId: m.userId,
      email: isOwner ? m.invitedEmail : null,
      status: m.status,
      role: m.role,
      name: (m.userId && identity.get(m.userId)?.name) || (isOwner ? m.invitedEmail : 'Member'),
      imageUrl: m.userId ? identity.get(m.userId)?.imageUrl : undefined,
    })),
  });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  if (!SHARING_ENABLED) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // Same anti-enumeration bucket as project invites.
  const blocked = await enforce(identifierFor(userId, req), 'oauthStart');
  if (blocked) return blocked;

  const { id } = await params;
  const access = await getWorkspaceAccess(id, userId);
  if (!access || access.role !== 'owner') return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const tier = await getUserTier(userId);
  if (tier !== 'pro' && tier !== 'max') {
    return NextResponse.json({ error: 'Sharing requires a Pro or Max plan.', upgrade: true }, { status: 402 });
  }

  const body = (await req.json().catch(() => null)) as { email?: string } | null;
  const email = body?.email ? normalizeEmail(body.email) : '';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return NextResponse.json({ error: 'A valid email address is required.' }, { status: 400 });
  }
  const ownerEmail = await getEmailForClerkUser(userId);
  if (ownerEmail && normalizeEmail(ownerEmail.email) === email) {
    return NextResponse.json({ error: 'That’s you. You already own this workspace.' }, { status: 400 });
  }

  const db = getDb();
  const [existing] = await db
    .select()
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.workspaceId, id), eq(workspaceMembers.invitedEmail, email)))
    .limit(1);
  if (existing?.status === 'active') {
    return NextResponse.json({ error: 'That person already has access.' }, { status: 409 });
  }
  if (existing?.status === 'pending' && !inviteExpired(existing)) {
    return NextResponse.json({ error: 'An invite to that email is already pending.' }, { status: 409 });
  }

  const clerkUser = await findClerkUserByVerifiedEmail(email);
  // One of the owner's own other addresses.
  if (clerkUser?.userId === userId) {
    return NextResponse.json({ error: 'That’s you. You already own this workspace.' }, { status: 400 });
  }

  // Before anyone else can get in: the workspace and every project in it
  // are shared from now on (sticky).
  await markWorkspaceShared(id);

  const values = {
    userId: clerkUser?.userId ?? null,
    status: clerkUser ? ('active' as const) : ('pending' as const),
    role: 'editor' as const,
    invitedBy: userId,
    invitedAt: new Date(),
    acceptedAt: clerkUser ? new Date() : null,
    revokedAt: null,
  };
  try {
    if (existing) {
      await db.update(workspaceMembers).set(values).where(eq(workspaceMembers.id, existing.id));
    } else {
      await db.insert(workspaceMembers).values({ workspaceId: id, invitedEmail: email, ...values });
    }
  } catch (err) {
    // Two invites to the same email at once: the unique index wins.
    if ((err as { code?: string })?.code === '23505' || /unique/i.test(String((err as Error)?.message))) {
      return NextResponse.json({ error: 'An invite to that email is already pending.' }, { status: 409 });
    }
    throw err;
  }

  void sendWorkspaceInviteEmail({
    to: email,
    inviterName: ownerEmail?.name ?? 'A Botflow user',
    workspaceName: access.workspace.name,
    existingUser: Boolean(clerkUser),
  });

  return NextResponse.json({
    ok: true,
    status: values.status,
    message: clerkUser
      ? 'Added. They can open every project in this workspace now.'
      : 'Invite sent. They’ll get access when they sign up with that email.',
  });
}
