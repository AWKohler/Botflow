/**
 * DELETE /api/workspaces/[id]/members/[memberId] — the owner removes a
 *        member, or a member leaves. Immediate: requireProjectAccess reads
 *        live rows, so their next request to any project in the workspace is
 *        refused (unless they were also invited to that project on its own).
 */
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/server';
import { getDb } from '@/db';
import { workspaceMembers } from '@/db/schema';
import { SHARING_ENABLED } from '@/lib/feature-flags';
import { getWorkspaceAccess, isWorkspaceId } from '@/lib/workspaces';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string; memberId: string }> },
) {
  if (!SHARING_ENABLED) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id, memberId } = await params;
  if (!isWorkspaceId(memberId)) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const access = await getWorkspaceAccess(id, userId);
  if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const db = getDb();
  const [member] = await db
    .select()
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.id, memberId), eq(workspaceMembers.workspaceId, id)))
    .limit(1);
  if (!member || member.status === 'revoked') return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const isSelf = member.userId === userId;
  if (access.role !== 'owner' && !isSelf) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  await db
    .update(workspaceMembers)
    .set({ status: 'revoked', revokedAt: new Date() })
    .where(eq(workspaceMembers.id, memberId));
  return NextResponse.json({ ok: true, left: isSelf && access.role !== 'owner' });
}
