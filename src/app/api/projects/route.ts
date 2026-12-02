import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/db';
import { projects, projectMembers, workspaces } from '@/db/schema';
import { desc, eq, isNull, and, inArray, ne, or, sql } from 'drizzle-orm';
import { SHARING_ENABLED } from '@/lib/feature-flags';
import { sanitizeProjectForRole } from '@/lib/project-access';
import { claimPendingInvites, verifiedEmailsForUser } from '@/lib/sharing';
import { auth, identityClient } from '@/lib/auth/server';
import {
  DEFAULT_WORKSPACE_ID,
  claimPendingWorkspaceInvites,
  creationColumns,
  memberWorkspaceIds,
  resolveCreationTarget,
  resyncWorkspaceSwitches,
  isWorkspaceReferenceError,
} from '@/lib/workspaces';
import { getUserTierAndLimits, isBetaUser } from '@/lib/tier';
import { countUserProjects, projectWithinOwnerLimit } from '@/lib/usage';
import { limitReachedResponse } from '@/lib/plan-response';
import { isManagedConvexEnabled, normalizeProjectPlatform, normalizeBackendType, type ProjectPlatform, type BackendType } from '@/lib/project-platform';
import { isModelDisabled, modelDisabledReason, resolveModelId } from '@/lib/agent/models';
import { chooseProviderForNewProject } from '@/lib/sandbox-provider';
import { canUseSwift } from '@/lib/swift-access';
import { tagProjectIfInHackathon } from '@/lib/hackathon/store';

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const db = getDb();
    const owned = await db
      .select()
      .from(projects)
      .where(and(eq(projects.userId, userId), isNull(projects.deletedAt)))
      .orderBy(desc(projects.lastOpened), desc(projects.createdAt));
    // `workspaceKey` is where the projects page files a project for THIS
    // viewer: 'default' (their own Default), a workspace id, or 'shared'
    // (shared with them on its own, outside any workspace they belong to).
    const ownedOut = owned.map((p) => ({ ...p, workspaceKey: p.workspaceId ?? DEFAULT_WORKSPACE_ID }));

    if (!SHARING_ENABLED) return NextResponse.json(await withCreatorNames(userId, ownedOut));

    // Lazy invite claim — fallback for a missed user.created webhook. Cheap
    // when there's nothing pending for this user's emails.
    try {
      const emails = await verifiedEmailsForUser(userId);
      await claimPendingInvites(userId, emails);
      await claimPendingWorkspaceInvites(userId, emails);
    } catch {
      // Best-effort; the webhook is the primary claim path.
    }

    // Projects in workspaces shared with this user, then projects shared
    // with them on their own. Secret fields are stripped (editor role);
    // `shared: true` lets the projects page badge them.
    const workspaceIds = await memberWorkspaceIds(userId);
    const memberships = await db
      .select({ projectId: projectMembers.projectId })
      .from(projectMembers)
      .where(and(eq(projectMembers.userId, userId), eq(projectMembers.status, 'active')));
    if (memberships.length === 0 && workspaceIds.length === 0) {
      return NextResponse.json(await withCreatorNames(userId, ownedOut));
    }

    const conditions = [];
    if (memberships.length > 0) conditions.push(inArray(projects.id, memberships.map((m) => m.projectId)));
    if (workspaceIds.length > 0) {
      // Only projects owned by the workspace's owner (always true; belt and braces).
      conditions.push(
        and(
          inArray(projects.workspaceId, workspaceIds),
          sql`${projects.userId} = (select ${workspaces.ownerId} from ${workspaces} where ${workspaces.id} = ${projects.workspaceId})`,
        ),
      );
    }
    const shared = await db
      .select()
      .from(projects)
      .where(and(or(...conditions), isNull(projects.deletedAt), ne(projects.userId, userId)))
      .orderBy(desc(projects.lastOpened));
    const inMyWorkspaces = new Set(workspaceIds);
    const sharedOut = shared.map((p) => ({
      ...sanitizeProjectForRole(p, 'editor'),
      shared: true,
      workspaceKey: p.workspaceId && inMyWorkspaces.has(p.workspaceId) ? p.workspaceId : 'shared',
    }));
    return NextResponse.json(await withCreatorNames(userId, [...ownedOut, ...sharedOut]));
  } catch (err) {
    console.error(err);
    return NextResponse.json({ error: 'Failed to fetch projects' }, { status: 500 });
  }
}

/** Name who created each project someone else created (members creating in
 *  a shared workspace), for the "by Sam" line on its card. */
async function withCreatorNames<T extends { createdBy: string | null; userId: string }>(
  viewerId: string,
  rows: T[],
): Promise<Array<T & { createdByName?: string }>> {
  const ids = [...new Set(rows.map((r) => r.createdBy).filter((c): c is string => Boolean(c) && c !== viewerId))];
  if (ids.length === 0) return rows;
  const names = new Map<string, string>();
  try {
    const client = await identityClient();
    const { data } = await client.users.getUserList({ userId: ids, limit: 100 });
    for (const u of data) names.set(u.id, u.fullName ?? u.firstName ?? 'A member');
  } catch {
    return rows;
  }
  return rows.map((r) => (r.createdBy && names.has(r.createdBy) ? { ...r, createdByName: names.get(r.createdBy) } : r));
}

export async function POST(request: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    const body = await request.json();
    const { name, platform, model, backendType, workspaceId } = body as {
      name?: string;
      platform?: ProjectPlatform;
      backendType?: BackendType;
      model?: string;
      workspaceId?: string | null;
    };

    if (!name) {
      return NextResponse.json({ error: 'Project name is required' }, { status: 400 });
    }

    // Reject globally disabled models (e.g. rescinded by the provider) before
    // they can be persisted as a project's preferred model — applies to every
    // user and auth path.
    if (model && isModelDisabled(resolveModelId(model))) {
      return NextResponse.json({ error: modelDisabledReason(resolveModelId(model)) }, { status: 403 });
    }

    // Which workspace, and so who owns the project: a member creating in a
    // shared workspace creates it for the workspace's owner, on the owner's
    // plan (limits, sandbox backend, managed Convex).
    const target = await resolveCreationTarget(userId, workspaceId);
    if (!target.ok) return NextResponse.json({ error: target.error, code: target.code }, { status: target.status });
    const ownerId = target.ownerId;

    // Enforce project count limit (beta testers are exempt)
    const [limits, currentCount, beta] = await Promise.all([
      getUserTierAndLimits(ownerId),
      countUserProjects(ownerId),
      isBetaUser(ownerId),
    ]);

    if (!beta && currentCount >= limits.maxProjects) {
      if (target.onBehalfOfOwner) {
        return NextResponse.json(
          { error: "This workspace's owner has reached their plan's project limit.", code: 'workspace_owner_limit' },
          { status: 403 },
        );
      }
      return limitReachedResponse({
        limitType: 'project_count',
        current: currentCount,
        limit: limits.maxProjects,
        tier: limits.tier,
      });
    }

    const db = getDb();
    const resolvedPlatform = normalizeProjectPlatform(platform);
    // normalizeProjectPlatform enforces the global kill switch. The entitlement
    // gate allows Pro/Max subscribers plus invited beta users (whose effective
    // tier is automatically raised to Pro).
    if (resolvedPlatform === 'swift' && !(await canUseSwift(ownerId))) {
      return NextResponse.json(
        { error: 'Swift projects require a Pro or Max plan, or beta access.' },
        { status: 403 },
      );
    }
    const resolvedBackendType = normalizeBackendType(backendType);
    // Bring-your-own Convex provisions in the creator's own Convex account,
    // which can't back a project someone else owns.
    if (resolvedBackendType === 'user' && target.onBehalfOfOwner) {
      return NextResponse.json(
        { error: 'Bring your own Convex is only available to the workspace owner. Choose Managed or No backend.' },
        { status: 403 },
      );
    }
    // A 'platform' project would get a managed Convex backend lazily on its
    // first convexDeploy — refuse it up front while managed Convex is off.
    if (resolvedBackendType === 'platform' && !isManagedConvexEnabled()) {
      return NextResponse.json(
        { error: 'Botflow-managed Convex is not available. Use Bring Your Own Convex or No Backend.' },
        { status: 403 },
      );
    }
    // MuhKoo is in private beta — gate it at creation, mirroring Swift above.
    if (resolvedBackendType === 'muhkoo' && !(await isBetaUser(ownerId))) {
      return NextResponse.json(
        { error: 'MuhKoo backends are currently in private beta.' },
        { status: 403 },
      );
    }
    // Stamp the sandbox template up-front so the reaper / auto-reseed paths
    // know how to repopulate /vercel/sandbox after a true 404.
    const sandboxTemplate: 'swift' | 'swiftConvex' | 'vite' | 'viteConvex' | 'viteMuhkoo' | null =
      resolvedPlatform === 'swift'
        ? (resolvedBackendType === 'none' ? 'swift' : 'swiftConvex')
        : resolvedPlatform === 'sandboxed-web'
          ? (resolvedBackendType === 'muhkoo'
              ? 'viteMuhkoo'
              : resolvedBackendType === 'none' ? 'vite' : 'viteConvex')
          : null;
    // Free-tier owners get the self-hosted sandbox backend (when the rollout
    // switch is on); paid tiers stay on Vercel Sandbox. Sticky for the life
    // of the project — the sandbox's files live on whichever backend this picks.
    const sandboxProvider = await chooseProviderForNewProject(ownerId);
    const [newProject] = await db
      .insert(projects)
      .values({
        name,
        ...creationColumns(target, userId),
        platform: resolvedPlatform,
        backendType: resolvedBackendType,
        sandboxTemplate,
        sandboxProvider,
        // Legacy/renamed ids map to their successor; unknown → default model.
        model: resolveModelId(model),
      })
      .returning();

    // Parallel creates can all pass the count above; the latest past the
    // limit give their slot back.
    if (!beta && !(await projectWithinOwnerLimit(ownerId, limits.maxProjects))) {
      await db.delete(projects).where(eq(projects.id, newProject.id));
      if (target.onBehalfOfOwner) {
        return NextResponse.json(
          { error: "This workspace's owner has reached their plan's project limit.", code: 'workspace_owner_limit' },
          { status: 403 },
        );
      }
      return limitReachedResponse({
        limitType: 'project_count',
        current: currentCount,
        limit: limits.maxProjects,
        tier: limits.tier,
      });
    }

    // Created by a contestant while a hackathon's clock runs: it is the hackathon's.
    if (!target.onBehalfOfOwner) await tagProjectIfInHackathon(newProject.id, userId, newProject.name);

    if (target.workspaceId) {
      await resyncWorkspaceSwitches(newProject.id);
      const [fresh] = await db.select().from(projects).where(eq(projects.id, newProject.id)).limit(1);
      return NextResponse.json(fresh ?? newProject, { status: 201 });
    }
    return NextResponse.json(newProject, { status: 201 });
  } catch (err) {
    // The workspace was deleted between the check and the insert (its FK).
    if (isWorkspaceReferenceError(err)) {
      return NextResponse.json({ error: 'That workspace no longer exists.', code: 'workspace_not_found' }, { status: 409 });
    }
    console.error(err);
    return NextResponse.json({ error: 'Failed to create project' }, { status: 500 });
  }
}
