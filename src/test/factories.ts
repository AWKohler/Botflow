import { and, eq, isNull } from 'drizzle-orm';
import { projectMembers, projects, workspaceMembers, workspaces } from '@/db/schema';
import { currentTestDb } from './db';

type NewProject = typeof projects.$inferInsert;
type NewMember = typeof projectMembers.$inferInsert;

export async function createProject(overrides: Partial<NewProject> & { userId: string }) {
  const [row] = await currentTestDb()
    .insert(projects)
    .values({ name: 'Test project', platform: 'sandboxed-web', ...overrides })
    .returning();
  return row;
}

/** Adds a member row. Like a real invite, it marks the project shared
 *  (projects.shared_at) if it wasn't already. */
export async function addMember(projectId: string, userId: string, overrides: Partial<NewMember> = {}) {
  await currentTestDb()
    .update(projects)
    .set({ sharedAt: new Date() })
    .where(and(eq(projects.id, projectId), isNull(projects.sharedAt)));
  const [row] = await currentTestDb()
    .insert(projectMembers)
    .values({
      projectId,
      userId,
      invitedEmail: `${userId}@example.test`,
      invitedBy: 'owner',
      status: 'active',
      acceptedAt: new Date(),
      ...overrides,
    })
    .returning();
  return row;
}

export async function createWorkspace(overrides: Partial<typeof workspaces.$inferInsert> & { ownerId: string }) {
  const [row] = await currentTestDb()
    .insert(workspaces)
    .values({ name: 'Team', ...overrides })
    .returning();
  return row;
}

/** Adds a workspace member row. Like a real invite, it marks the workspace
 *  and its projects shared first. */
export async function addWorkspaceMember(
  workspaceId: string,
  userId: string,
  overrides: Partial<typeof workspaceMembers.$inferInsert> = {},
) {
  await currentTestDb()
    .update(workspaces)
    .set({ sharedAt: new Date() })
    .where(and(eq(workspaces.id, workspaceId), isNull(workspaces.sharedAt)));
  await currentTestDb()
    .update(projects)
    .set({ sharedAt: new Date() })
    .where(and(eq(projects.workspaceId, workspaceId), isNull(projects.sharedAt)));
  const [row] = await currentTestDb()
    .insert(workspaceMembers)
    .values({
      workspaceId,
      userId,
      invitedEmail: `${userId}@example.test`,
      invitedBy: 'owner',
      status: 'active',
      acceptedAt: new Date(),
      ...overrides,
    })
    .returning();
  return row;
}
