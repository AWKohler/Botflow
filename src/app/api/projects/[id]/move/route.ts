/**
 * POST /api/projects/[id]/move { workspaceId } — the project's owner moves it
 * to another workspace they own ('default' for their Default workspace). A
 * project never changes owner by moving, so a workspace someone else shared
 * with you is never a destination.
 *
 * Moving into a workspace that has ever been shared is sharing the project:
 * its sandbox is secured first (purged of personal credentials, marked shared
 * for good), fail-closed, exactly like a project's first invite.
 */
import { NextRequest, NextResponse } from 'next/server';
import { and, eq, sql } from 'drizzle-orm';
import { auth } from '@/lib/auth/server';
import { getDb } from '@/db';
import { projects, workspaceMembers, workspaces } from '@/db/schema';
import { requireProjectAccess } from '@/lib/project-access';
import {
  SandboxCredentialLockTimeout,
  SandboxCredentialLockUnavailable,
  SandboxCredentialWriteInProgress,
  secureProjectForSharing,
} from '@/lib/sandbox-credentials';
import {
  DEFAULT_WORKSPACE_ID,
  SWITCHES_OFF,
  checkMoveTarget,
  resyncWorkspaceSwitches,
  workspaceSwitchColumnsFromRow,
} from '@/lib/workspaces';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// Securing may resume the sandbox to purge a personal credential.
export const maxDuration = 120;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const { id } = await params;
  const access = await requireProjectAccess(id, userId, 'owner');
  if (!access || access.project.deletedAt) return NextResponse.json({ error: 'Not found' }, { status: 404 });

  const body = (await req.json().catch(() => null)) as { workspaceId?: unknown } | null;
  if (!body || !('workspaceId' in body)) {
    return NextResponse.json({ error: 'workspaceId is required.' }, { status: 400 });
  }
  const check = await checkMoveTarget(access.project, body.workspaceId);
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: check.status });
  const target = check.workspace;

  let stoppedAgents = 0;
  if (target && (target.sharedAt || (await hasAnyMemberRow(target.id)))) {
    try {
      ({ stoppedAgents } = await secureProjectForSharing(id));
    } catch (err) {
      console.error('[workspaces] could not secure project before moving it into a shared workspace:', err);
      if (err instanceof SandboxCredentialWriteInProgress) {
        return NextResponse.json(
          { error: 'An agent using your ChatGPT plan is starting in this project. Try again in a few minutes.' },
          { status: 409 },
        );
      }
      if (err instanceof SandboxCredentialLockTimeout) {
        return NextResponse.json({ error: 'This project is being changed right now. Try again in a moment.' }, { status: 503 });
      }
      if (err instanceof SandboxCredentialLockUnavailable) {
        return NextResponse.json({ error: 'Shared workspaces aren’t available on this deployment right now.' }, { status: 503 });
      }
      return NextResponse.json(
        { error: 'Couldn’t prepare this project’s sandbox for a shared workspace. Try again in a minute.' },
        { status: 503 },
      );
    }
  }

  // Re-check ownership in the write itself: the project still belongs to the
  // caller, and the destination still belongs to the project's owner.
  const [moved] = await getDb()
    .update(projects)
    .set({
      workspaceId: target?.id ?? null,
      updatedAt: new Date(),
      ...(target
        ? {
            // If the destination was shared after the check above, the project
            // is shared from now on too (its sandbox is secured on a member's
            // first visit). Read in this statement, so no share can slip
            // between the check and the write.
            sharedAt: sql`coalesce(${projects.sharedAt}, (select w.shared_at from ${workspaces} w where w.id = ${target.id}))`,
            ...workspaceSwitchColumnsFromRow(target.id),
          }
        : // Leaving a workspace: its permissions don't stay behind.
          SWITCHES_OFF),
    })
    .where(
      and(
        eq(projects.id, id),
        eq(projects.userId, userId),
        target
          ? sql`exists (select 1 from ${workspaces} w where w.id = ${target.id} and w.owner_id = ${projects.userId})`
          : sql`true`,
      ),
    )
    .returning({ id: projects.id, workspaceId: projects.workspaceId });
  if (!moved) return NextResponse.json({ error: 'That workspace no longer exists.' }, { status: 409 });
  if (target) await resyncWorkspaceSwitches(id);

  return NextResponse.json({ ok: true, workspaceId: moved.workspaceId ?? DEFAULT_WORKSPACE_ID, stoppedAgents });
}

async function hasAnyMemberRow(workspaceId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(eq(workspaceMembers.workspaceId, workspaceId))
    .limit(1);
  return Boolean(row);
}
