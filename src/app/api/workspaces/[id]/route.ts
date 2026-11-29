/**
 * PATCH  /api/workspaces/[id] — owner renames it or changes its
 *        workspace-wide permissions.
 * DELETE /api/workspaces/[id] — owner deletes it. Its projects move back to
 *        the owner's Default workspace (FK ON DELETE SET NULL) and its members
 *        lose access to them. Nothing else about the projects changes: they
 *        stay marked shared if they ever were.
 */
import { NextRequest, NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { auth } from '@/lib/auth/server';
import { getDb } from '@/db';
import { workspaces } from '@/db/schema';
import { getWorkspaceAccess, normalizeWorkspaceName, workspaceProjectIds } from '@/lib/workspaces';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const SWITCHES = ['membersCanCreate', 'editorsCanPush', 'editorsManageBackend', 'shareOwnerCredits'] as const;
type SwitchName = (typeof SWITCHES)[number];

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const access = await getWorkspaceAccess(id, userId);
  if (!access || access.role !== 'owner') return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });

  const updates: Partial<Record<SwitchName, boolean>> & { name?: string; updatedAt?: Date } = {};
  if ('name' in body) {
    const name = normalizeWorkspaceName(body.name);
    if (!name) return NextResponse.json({ error: 'That name can’t be used.' }, { status: 400 });
    updates.name = name;
  }
  for (const key of SWITCHES) {
    if (typeof body[key] === 'boolean') updates[key] = body[key] as boolean;
  }
  if (Object.keys(updates).length === 0) return NextResponse.json({ error: 'Nothing to update.' }, { status: 400 });

  updates.updatedAt = new Date();
  const [workspace] = await getDb().update(workspaces).set(updates).where(eq(workspaces.id, id)).returning();
  return NextResponse.json({ workspace });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const access = await getWorkspaceAccess(id, userId);
  if (!access || access.role !== 'owner') return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const moved = (await workspaceProjectIds(id)).length;
  await getDb().delete(workspaces).where(eq(workspaces.id, id));
  return NextResponse.json({ ok: true, movedToDefault: moved });
}
