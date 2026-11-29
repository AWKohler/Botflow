/**
 * Workspaces: named groups of projects that can be shared as a whole.
 *
 * Model (agreed with the product owner, 2026-11):
 *  - Every project lives in exactly one workspace. Each user has a Default
 *    workspace that has NO database row: projects.workspace_id IS NULL means
 *    "the owner's Default". Default is private: it can't be shared, renamed
 *    or deleted.
 *  - The owner of a workspace owns every project in it (projects.userId),
 *    including projects a member created there (projects.createdBy records
 *    who). So plan limits, sandbox backend, managed Convex and billing for
 *    those projects are the owner's, exactly as if the owner had created them.
 *  - Active workspace members open every project in the workspace as editors.
 *  - The workspace's permission switches replace the per-project share
 *    switches for every project in it (applyWorkspaceSwitches, used by
 *    requireProjectAccess, the one access check every route and agent tool
 *    goes through). They are also copied onto each project's own columns
 *    (workspaceSwitchColumns) whenever they change or a project enters the
 *    workspace, so code that reads the project row directly (an older
 *    deployment still serving during a rollout) sees the same values.
 *  - A project moves only between workspaces with the same owner, and only
 *    its owner can move it.
 *  - Sharing a workspace (first invite) marks it and all its projects
 *    shared, sticky, like project sharing (src/lib/sandbox-credentials.ts):
 *    a member's first visit to each project purges its sandbox first.
 */
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { getDb } from '@/db';
import { projects, workspaceMembers, workspaces, type Project, type Workspace, type WorkspaceMember } from '@/db/schema';
import { SHARING_ENABLED } from '@/lib/feature-flags';
import { inviteExpired } from '@/lib/sharing';
import { getUserTier, isBetaUser } from '@/lib/tier';
import { isManagedConvexEnabled, isSwiftPlatformEnabled } from '@/lib/project-platform';

export const DEFAULT_WORKSPACE_NAME = 'Default';
/** The id clients use for a user's own Default workspace. */
export const DEFAULT_WORKSPACE_ID = 'default';
export const WORKSPACE_NAME_MAX = 48;
export const MAX_WORKSPACES_PER_USER = 50;

export type WorkspaceRole = 'owner' | 'editor';

export interface WorkspaceAccess {
  workspace: Workspace;
  role: WorkspaceRole;
}

/** Trimmed, single-spaced, at most WORKSPACE_NAME_MAX; null if empty or
 *  if it would read as the Default workspace. */
export function normalizeWorkspaceName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim().slice(0, WORKSPACE_NAME_MAX).trim();
  if (!name) return null;
  if (name.toLowerCase() === DEFAULT_WORKSPACE_NAME.toLowerCase()) return null;
  return name;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isWorkspaceId(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

/**
 * Whether `userId` may use workspace `workspaceId`, and as what. Returns null
 * for "doesn't exist" and "no access" alike (callers answer 404 for both).
 * Members count only while SHARING_ENABLED, like project members.
 */
export async function getWorkspaceAccess(workspaceId: string, userId: string): Promise<WorkspaceAccess | null> {
  if (!isWorkspaceId(workspaceId)) return null;
  const db = getDb();
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!workspace) return null;
  if (workspace.ownerId === userId) return { workspace, role: 'owner' };
  if (!SHARING_ENABLED) return null;
  if (!(await isActiveWorkspaceMember(workspaceId, userId))) return null;
  return { workspace, role: 'editor' };
}

export async function isActiveWorkspaceMember(workspaceId: string, userId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, workspaceId),
        eq(workspaceMembers.userId, userId),
        eq(workspaceMembers.status, 'active'),
      ),
    )
    .limit(1);
  return Boolean(row);
}

/** Ids of the workspaces `userId` is an active member of (not owner). */
export async function memberWorkspaceIds(userId: string): Promise<string[]> {
  if (!SHARING_ENABLED) return [];
  const rows = await getDb()
    .select({ workspaceId: workspaceMembers.workspaceId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.status, 'active')));
  return rows.map((r) => r.workspaceId);
}

type SwitchFields = 'editorsCanPush' | 'editorsManageBackend' | 'shareOwnerCredits' | 'shareOwnerOauth';

/**
 * A project in a workspace takes its permission switches from the
 * workspace. (Owner OAuth sharing is not offered for workspaces.) Projects in
 * the Default workspace keep their own.
 */
export function applyWorkspaceSwitches<P extends Pick<Project, SwitchFields>>(
  project: P,
  workspace: Pick<Workspace, 'editorsCanPush' | 'editorsManageBackend' | 'shareOwnerCredits'> | null,
): P {
  if (!workspace) return project;
  return {
    ...project,
    editorsCanPush: workspace.editorsCanPush,
    editorsManageBackend: workspace.editorsManageBackend,
    shareOwnerCredits: workspace.shareOwnerCredits,
    shareOwnerOauth: false,
  };
}

/** The project columns that mirror a workspace's switches. */
export function workspaceSwitchColumns(
  workspace: Pick<Workspace, 'editorsCanPush' | 'editorsManageBackend' | 'shareOwnerCredits'>,
) {
  return {
    editorsCanPush: workspace.editorsCanPush,
    editorsManageBackend: workspace.editorsManageBackend,
    shareOwnerCredits: workspace.shareOwnerCredits,
    shareOwnerOauth: false,
  };
}

/** Same, read from the workspace row inside the statement that writes the
 *  project. `workspaceId` may be the projects.workspace_id column itself (a
 *  correlated read, for re-syncing a project from its own workspace). */
export function workspaceSwitchColumnsFromRow(workspaceId: string | AnyPgColumn) {
  const col = (c: AnyPgColumn) =>
    sql<boolean>`coalesce((select ${c} from ${workspaces} where ${workspaces.id} = ${workspaceId}), false)`;
  return {
    editorsCanPush: col(workspaces.editorsCanPush),
    editorsManageBackend: col(workspaces.editorsManageBackend),
    shareOwnerCredits: col(workspaces.shareOwnerCredits),
    shareOwnerOauth: false,
  };
}

/** A project leaving a workspace (moved to Default, or its workspace
 *  deleted) doesn't keep the workspace's permissions as its own: every
 *  switch goes back to off, the safe default; the owner can turn them on
 *  again from the project's share sheet. */
export const SWITCHES_OFF = {
  editorsCanPush: false,
  editorsManageBackend: false,
  shareOwnerCredits: false,
  shareOwnerOauth: false,
} as const;

/**
 * Re-copy a project's switches from its workspace, after creating it in one
 * or moving it into one. The write that put it there read the workspace in
 * the same statement, but a switch change committing while that write was
 * still uncommitted could miss the project; a statement that starts after
 * the write committed either sees the change, or the change's own sweep of
 * the workspace's projects (which runs after the workspace row commits) sees
 * this project.
 */
export async function resyncWorkspaceSwitches(projectId: string): Promise<void> {
  await getDb()
    .update(projects)
    .set(workspaceSwitchColumnsFromRow(projects.workspaceId))
    .where(and(eq(projects.id, projectId), sql`${projects.workspaceId} is not null`));
}

export async function loadWorkspace(workspaceId: string): Promise<Workspace | null> {
  const [workspace] = await getDb().select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  return workspace ?? null;
}

// ─── Where a new project goes ────────────────────────────────────────────────

export type CreationTarget =
  | {
      ok: true;
      /** The project's owner: the creator for Default, else the workspace owner. */
      ownerId: string;
      /** NULL = the owner's (= creator's) Default workspace. */
      workspaceId: string | null;
      workspace: Workspace | null;
      /** True when the creator isn't the owner (a member creating in a
       *  shared workspace). */
      onBehalfOfOwner: boolean;
    }
  | { ok: false; status: 403 | 404; error: string; code: 'workspace_not_found' | 'workspace_create_not_allowed' };

/**
 * Resolve the workspace a new project should be created in. `requested` is
 * whatever the client sent: missing, '', 'default' or null → the creator's
 * Default workspace.
 */
export async function resolveCreationTarget(creatorId: string, requested: unknown): Promise<CreationTarget> {
  if (requested == null || requested === '' || requested === DEFAULT_WORKSPACE_ID) {
    return { ok: true, ownerId: creatorId, workspaceId: null, workspace: null, onBehalfOfOwner: false };
  }
  const access = typeof requested === 'string' ? await getWorkspaceAccess(requested, creatorId) : null;
  if (!access) {
    return { ok: false, status: 404, error: 'That workspace no longer exists or you no longer have access to it.', code: 'workspace_not_found' };
  }
  if (access.role !== 'owner' && !access.workspace.membersCanCreate) {
    return {
      ok: false,
      status: 403,
      error: "The owner of this workspace hasn't allowed members to create projects in it.",
      code: 'workspace_create_not_allowed',
    };
  }
  return {
    ok: true,
    ownerId: access.workspace.ownerId,
    workspaceId: access.workspace.id,
    workspace: access.workspace,
    onBehalfOfOwner: access.role !== 'owner',
  };
}

/**
 * Columns to set on a project created at `target`. A project created in a
 * workspace that has ever been shared is shared from birth: no personal
 * credential ever goes into its sandbox. shared_at is read in the INSERT
 * itself, so it reflects the workspace at that instant (a share that lands
 * later marks it too; see markWorkspaceShared).
 */
export function creationColumns(target: Extract<CreationTarget, { ok: true }>, creatorId: string) {
  return {
    userId: target.ownerId,
    workspaceId: target.workspaceId,
    createdBy: creatorId,
    ...(target.workspaceId
      ? {
          sharedAt: sql`(select ${workspaces.sharedAt} from ${workspaces} where ${workspaces.id} = ${target.workspaceId})`,
          ...workspaceSwitchColumnsFromRow(target.workspaceId),
        }
      : {}),
  } as const;
}

// ─── Sharing a workspace ─────────────────────────────────────────────────────

/**
 * Mark a workspace and every project in it as shared (sticky). Call before
 * admitting anyone. It doesn't purge sandboxes (that could mean waking
 * dozens): requireProjectAccess secures each project before a member's first
 * request reaches it, and no new personal credential can be written to a
 * project once its shared_at is set.
 */
export async function markWorkspaceShared(workspaceId: string): Promise<void> {
  const db = getDb();
  await db
    .update(workspaces)
    .set({ sharedAt: sql`coalesce(${workspaces.sharedAt}, now())` })
    .where(eq(workspaces.id, workspaceId));
  await db
    .update(projects)
    .set({ sharedAt: sql`coalesce(${projects.sharedAt}, now())` })
    .where(eq(projects.workspaceId, workspaceId));
}

/**
 * Whether anyone besides the owner may ever have had access to this project
 * through its workspace: the workspace was shared, or has any member row at
 * all (any status, like the project-member check it pairs with).
 */
export async function projectWorkspaceEverShared(projectId: string): Promise<boolean> {
  const rows = await getDb().execute(sql`
    select 1 from ${projects} p
      join ${workspaces} w on w.id = p.workspace_id
     where p.id = ${projectId}
       and (w.shared_at is not null
            or exists (select 1 from ${workspaceMembers} m where m.workspace_id = w.id))
     limit 1`);
  return rowCount(rows) > 0;
}

function rowCount(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  const r = result as { rows?: unknown[] } | null;
  return r?.rows?.length ?? 0;
}

// ─── Listing ─────────────────────────────────────────────────────────────────

export interface WorkspaceSummary {
  /** DEFAULT_WORKSPACE_ID for the viewer's own Default. */
  id: string;
  name: string;
  role: WorkspaceRole;
  isDefault: boolean;
  ownerId: string;
  /** Whether the viewer may create projects here. */
  canCreate: boolean;
  /** Active + pending members (owner excluded). Owner's view only; 0 for members. */
  memberCount: number;
  membersCanCreate: boolean;
  editorsCanPush: boolean;
  editorsManageBackend: boolean;
  shareOwnerCredits: boolean;
  /** Owner's view: anyone besides the owner has ever been invited (moving a
   *  project in shares it, for good). */
  everShared: boolean;
  /** A workspace shared with the viewer: what a project they create there
   *  may use, on the OWNER's plan. Null for the viewer's own workspaces
   *  (their own plan applies). */
  creation: { swift: boolean; managedConvex: boolean; muhkoo: boolean } | null;
  createdAt: string | null;
}

/** What a project created in `ownerId`'s workspace may use (the server
 *  re-checks all of it at creation). */
async function creationCapabilities(ownerId: string): Promise<NonNullable<WorkspaceSummary['creation']>> {
  const [tier, beta] = await Promise.all([
    getUserTier(ownerId).catch(() => 'free' as const),
    isBetaUser(ownerId).catch(() => false),
  ]);
  const paid = tier === 'pro' || tier === 'max';
  return {
    swift: isSwiftPlatformEnabled() && (beta || paid),
    managedConvex:
      isManagedConvexEnabled() && (beta || paid || process.env.ALLOW_CLOUD_CONVEX_FOR_ALL === 'true'),
    muhkoo: beta,
  };
}

/** The viewer's Default first, then their own workspaces (oldest first),
 *  then workspaces shared with them. */
export async function listWorkspacesForUser(userId: string): Promise<WorkspaceSummary[]> {
  const db = getDb();
  const sharedIds = await memberWorkspaceIds(userId);
  const rows = await db
    .select()
    .from(workspaces)
    .where(
      sharedIds.length > 0
        ? or(eq(workspaces.ownerId, userId), inArray(workspaces.id, sharedIds))
        : eq(workspaces.ownerId, userId),
    )
    .orderBy(workspaces.createdAt);

  const owned = rows.filter((w) => w.ownerId === userId);
  const memberCounts = new Map<string, number>();
  if (owned.length > 0) {
    const members = await db
      .select()
      .from(workspaceMembers)
      .where(and(inArray(workspaceMembers.workspaceId, owned.map((w) => w.id)), ne(workspaceMembers.status, 'revoked')));
    for (const m of members) {
      if (inviteExpired(m)) continue;
      memberCounts.set(m.workspaceId, (memberCounts.get(m.workspaceId) ?? 0) + 1);
    }
  }

  const sharedOwners = [...new Set(rows.filter((w) => w.ownerId !== userId).map((w) => w.ownerId))];
  const capabilities = new Map(
    await Promise.all(sharedOwners.map(async (o) => [o, await creationCapabilities(o)] as const)),
  );

  const summary = (w: Workspace): WorkspaceSummary => {
    const role: WorkspaceRole = w.ownerId === userId ? 'owner' : 'editor';
    return {
      id: w.id,
      name: w.name,
      role,
      isDefault: false,
      ownerId: w.ownerId,
      canCreate: role === 'owner' || w.membersCanCreate,
      memberCount: role === 'owner' ? (memberCounts.get(w.id) ?? 0) : 0,
      membersCanCreate: w.membersCanCreate,
      editorsCanPush: w.editorsCanPush,
      editorsManageBackend: w.editorsManageBackend,
      shareOwnerCredits: w.shareOwnerCredits,
      everShared: role === 'owner' && (w.sharedAt != null || (memberCounts.get(w.id) ?? 0) > 0),
      creation: role === 'owner' ? null : (capabilities.get(w.ownerId) ?? null),
      createdAt: w.createdAt.toISOString(),
    };
  };

  return [
    {
      id: DEFAULT_WORKSPACE_ID,
      name: DEFAULT_WORKSPACE_NAME,
      role: 'owner',
      isDefault: true,
      ownerId: userId,
      canCreate: true,
      memberCount: 0,
      membersCanCreate: false,
      editorsCanPush: false,
      editorsManageBackend: false,
      shareOwnerCredits: false,
      everShared: false,
      creation: null,
      createdAt: null,
    },
    ...owned.map(summary),
    ...rows.filter((w) => w.ownerId !== userId).map(summary),
  ];
}

export async function countOwnedWorkspaces(userId: string): Promise<number> {
  const [row] = await getDb()
    .select({ n: sql<number>`count(*)::int` })
    .from(workspaces)
    .where(eq(workspaces.ownerId, userId));
  return row?.n ?? 0;
}

// ─── Moving projects ─────────────────────────────────────────────────────────

export type MoveTargetCheck =
  | { ok: true; workspace: Workspace | null }
  | { ok: false; status: 400 | 403 | 404; error: string };

/**
 * May the project's owner move it to `target` (a workspace id, or
 * DEFAULT_WORKSPACE_ID / null for their Default)? Only to a workspace the
 * same person owns: a project never changes owner by moving.
 */
export async function checkMoveTarget(project: Pick<Project, 'userId' | 'workspaceId'>, target: unknown): Promise<MoveTargetCheck> {
  if (target == null || target === DEFAULT_WORKSPACE_ID) {
    if (project.workspaceId == null) return { ok: false, status: 400, error: 'The project is already in that workspace.' };
    return { ok: true, workspace: null };
  }
  if (!isWorkspaceId(target)) return { ok: false, status: 400, error: 'Unknown workspace.' };
  if (project.workspaceId === target) return { ok: false, status: 400, error: 'The project is already in that workspace.' };
  const workspace = await loadWorkspace(target);
  if (!workspace) return { ok: false, status: 404, error: 'That workspace no longer exists.' };
  if (workspace.ownerId !== project.userId) {
    return {
      ok: false,
      status: 403,
      error: "Projects can only move between workspaces you own. This one belongs to someone else.",
    };
  }
  return { ok: true, workspace };
}

// ─── Invites ─────────────────────────────────────────────────────────────────

/**
 * Claim pending workspace invites for a user by their verified emails (the
 * workspace twin of claimPendingInvites in src/lib/sharing.ts).
 */
export async function claimPendingWorkspaceInvites(userId: string, verifiedEmails: string[]): Promise<number> {
  if (!SHARING_ENABLED || verifiedEmails.length === 0) return 0;
  const db = getDb();
  const pending = await db
    .select()
    .from(workspaceMembers)
    .where(and(inArray(workspaceMembers.invitedEmail, verifiedEmails), eq(workspaceMembers.status, 'pending')));
  const claimable = pending.filter((m) => !inviteExpired(m));
  if (claimable.length === 0) return 0;
  const claimed = await db
    .update(workspaceMembers)
    .set({ userId, status: 'active', acceptedAt: new Date() })
    .where(
      and(
        inArray(workspaceMembers.id, claimable.map((m) => m.id)),
        // Never resurrect an invite revoked since the read above.
        eq(workspaceMembers.status, 'pending'),
      ),
    )
    .returning({ id: workspaceMembers.id });
  return claimed.length;
}

export function liveWorkspaceMembers(rows: WorkspaceMember[]): WorkspaceMember[] {
  return rows.filter((m) => m.status !== 'revoked' && !inviteExpired(m));
}

/**
 * A database error from the projects → workspaces reference: deleting a
 * workspace that still has projects (23001 restrict_violation), or writing a
 * project into a workspace that no longer exists (23503). drizzle wraps the
 * driver error as `cause`.
 */
export function isWorkspaceReferenceError(err: unknown): boolean {
  const pick = (e: unknown) => e as { code?: string; constraint?: string; message?: string; detail?: string } | null | undefined;
  for (const e of [pick(err), pick((err as { cause?: unknown } | null)?.cause)]) {
    if (!e) continue;
    const text = `${e.constraint ?? ''} ${e.message ?? ''} ${e.detail ?? ''}`;
    if ((e.code === '23001' || e.code === '23503') && /workspace/i.test(text)) return true;
  }
  return false;
}

/** Projects (not deleted) in a workspace. */
export async function workspaceProjectIds(workspaceId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.deletedAt)));
  return rows.map((r) => r.id);
}
