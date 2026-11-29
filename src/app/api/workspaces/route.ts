/**
 * GET  /api/workspaces — the viewer's workspaces: their Default (no row),
 *      the ones they own, and the ones shared with them.
 * POST /api/workspaces — create a workspace { name }.
 * See src/lib/workspaces.ts.
 */
import { NextRequest, NextResponse } from 'next/server';
import { auth, identityClient } from '@/lib/auth/server';
import { getDb } from '@/db';
import { workspaces } from '@/db/schema';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { SHARING_ENABLED } from '@/lib/feature-flags';
import { claimPendingInvites, verifiedEmailsForUser } from '@/lib/sharing';
import {
  MAX_WORKSPACES_PER_USER,
  claimPendingWorkspaceInvites,
  countOwnedWorkspaces,
  listWorkspacesForUser,
  normalizeWorkspaceName,
} from '@/lib/workspaces';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  try {
    // Claim pending invites first, so a workspace someone just invited this
    // user to is listed (the projects list claims them too).
    if (SHARING_ENABLED) {
      try {
        const emails = await verifiedEmailsForUser(userId);
        await claimPendingInvites(userId, emails);
        await claimPendingWorkspaceInvites(userId, emails);
      } catch {
        // Best-effort.
      }
    }
    const list = await listWorkspacesForUser(userId);
    // Name the owners of workspaces shared with the viewer.
    const ownerIds = [...new Set(list.filter((w) => w.ownerId !== userId).map((w) => w.ownerId))];
    const ownerNames = new Map<string, string>();
    if (ownerIds.length > 0) {
      try {
        const client = await identityClient();
        const { data } = await client.users.getUserList({ userId: ownerIds, limit: 100 });
        for (const u of data) ownerNames.set(u.id, u.fullName ?? u.firstName ?? 'Owner');
      } catch {
        // Names are decoration; the list still works without them.
      }
    }
    return NextResponse.json({
      workspaces: list.map((w) => ({
        ...w,
        ownerName: w.ownerId === userId ? null : (ownerNames.get(w.ownerId) ?? null),
      })),
    });
  } catch (err) {
    console.error('[workspaces] list failed:', err);
    return NextResponse.json({ error: 'Failed to load workspaces' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const blocked = await enforce(identifierFor(userId, req), 'write');
  if (blocked) return blocked;

  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  const name = normalizeWorkspaceName(body?.name);
  if (!name) {
    return NextResponse.json(
      { error: 'Give the workspace a name (and not "Default", which you already have).' },
      { status: 400 },
    );
  }
  if ((await countOwnedWorkspaces(userId)) >= MAX_WORKSPACES_PER_USER) {
    return NextResponse.json(
      { error: `You can have up to ${MAX_WORKSPACES_PER_USER} workspaces. Delete one you no longer use first.` },
      { status: 403 },
    );
  }
  const [workspace] = await getDb().insert(workspaces).values({ ownerId: userId, name }).returning();
  return NextResponse.json({ workspace }, { status: 201 });
}
