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
import { projects, workspaces } from '@/db/schema';
import {
  SWITCHES_OFF,
  getWorkspaceAccess,
  normalizeWorkspaceName,
  workspaceProjectIds,
  workspaceSwitchColumnsFromRow,
} from '@/lib/workspaces';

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
  const db = getDb();
  const [workspace] = await db.update(workspaces).set(updates).where(eq(workspaces.id, id)).returning();
  // Keep each project's own switch columns in step (read by anything that
  // doesn't apply the workspace overlay, e.g. an older deployment).
  if (SWITCHES.some((k) => k !== 'membersCanCreate' && k in updates)) {
    await db.update(projects).set(workspaceSwitchColumnsFromRow(id)).where(eq(projects.workspaceId, id));
  }
  return NextResponse.json({ workspace });
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const access = await getWorkspaceAccess(id, userId);
  if (!access || access.role !== 'owner') return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const moved = (await workspaceProjectIds(id)).length;
  const db = getDb();
  // Its projects go back to Default without the workspace's permissions
  // (the FK would only clear workspace_id).
  await db.update(projects).set({ workspaceId: null, ...SWITCHES_OFF, updatedAt: new Date() }).where(eq(projects.workspaceId, id));
  await db.delete(workspaces).where(eq(workspaces.id, id));
  return NextResponse.json({ ok: true, movedToDefault: moved });
}
