/**
 * PATCH  /api/workspaces/[id] — owner renames it or changes its
 *        workspace-wide permissions.
 * DELETE /api/workspaces/[id] — owner deletes it. Its projects move back to
 *        the owner's Default workspace with the workspace's permissions
 *        turned off, and its members lose access to them. They stay marked
 *        shared if they ever were.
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
  // Move its projects back to Default without the workspace's permissions,
  // then delete it. The FK is RESTRICT, so if a project was created in or
  // moved into the workspace between the two statements, the delete is
  // refused and we go round again: a project only ever reaches Default
  // through a write that also turns its switches off.
  for (let attempt = 0; attempt < 3; attempt++) {
    await db.update(projects).set({ workspaceId: null, ...SWITCHES_OFF, updatedAt: new Date() }).where(eq(projects.workspaceId, id));
    try {
      await db.delete(workspaces).where(eq(workspaces.id, id));
      return NextResponse.json({ ok: true, movedToDefault: moved });
    } catch (err) {
      if (!isForeignKeyViolation(err)) throw err;
    }
  }
  return NextResponse.json(
    { error: 'Projects are being added to this workspace right now. Try again in a moment.' },
    { status: 409 },
  );
}

function isForeignKeyViolation(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string }; message?: string } | null;
  // 23001 restrict_violation (ON DELETE RESTRICT), 23503 foreign_key_violation.
  const codes = new Set(['23001', '23503']);
  return codes.has(e?.code ?? '') || codes.has(e?.cause?.code ?? '') || /foreign key|referenced from table/i.test(String(e?.message ?? ''));
}
