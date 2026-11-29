# Workspaces

A workspace is a named group of projects that can be shared as a whole:
everyone in it can open every project in it and create new ones. Code:
`src/lib/workspaces.ts` (rules), `requireProjectAccess` in
`src/lib/project-access.ts` (enforcement), `src/app/api/workspaces/**`,
`src/app/api/projects/[id]/move`, `src/components/workspaces/**`.

## Model

- **Every project is in exactly one workspace.** Each user has a **Default**
  workspace with no database row: `projects.workspace_id IS NULL` means "the
  owner's Default". Default is private: it can't be shared, renamed or
  deleted. Old code that doesn't know about workspaces creates projects with
  a NULL workspace, so they land in Default without any backfill.
- **The workspace owner owns every project in it** (`projects.user_id`),
  including ones a member created (`projects.created_by` records who). Plan
  limits, the sandbox backend, managed Convex and billing are therefore the
  owner's, as if the owner had created the project. A member can't create a
  project on their own Convex account in someone else's workspace.
- **Members** (`workspace_members`, same lifecycle as `project_members`:
  pending until signup, claimed by verified email, revocable) open every
  project in the workspace as editors. Only active rows count, and only while
  `SHARING_ENABLED`.
- **Workspace-wide permissions** (`members_can_create`, `editors_can_push`,
  `editors_manage_backend`, `share_owner_credits`) replace the per-project
  share switches for every project in the workspace. `requireProjectAccess`
  applies them to the project row it returns, so every route and agent tool
  sees the workspace's values; the per-project switch endpoint refuses (409
  `managed_by_workspace`) for projects in a workspace. "Share my
  subscription" is not offered for workspaces.
- **Moving**: only a project's owner moves it, and only between workspaces
  they own (a project never changes owner). Workspaces shared with you are
  never a destination.
- **Deleting a workspace** moves its projects back to the owner's Default
  (`ON DELETE SET NULL`); members lose access.

## Sandboxes and personal credentials

A workspace that has ever had a member is **shared, for good**
(`workspaces.shared_at`), like a project (`projects.shared_at`):

- The first invite marks the workspace, then every project in it, shared
  before the member row is written (`markWorkspaceShared`).
- A project created in a shared workspace is shared from birth (its
  `shared_at` is read from the workspace inside the INSERT).
- Moving a project into a shared workspace secures it first (purges the
  sandbox, fail-closed), exactly like a project's first invite.
- Sandboxes aren't purged at invite time (a workspace may hold many):
  `requireProjectAccess` secures each project before a member's first
  request to it, as it already did for projects shared before tracking.
- The credential claim (`claimSandboxForCredential`) also refuses while the
  project's workspace is shared, closing the window between marking the
  workspace and marking its projects; `withPersonalSandboxCredential`'s
  member check covers workspace member rows too.

## UI

- Nothing about workspaces shows until a user has a second one (or a
  project shared with them on its own): the projects page has one quiet
  "New workspace" button. With several, it shows tabs (Default, owned,
  shared with you, "Shared with you" for one-off shares), a Manage button,
  and "Move to" in a project's menu.
- The landing page's ghost workspace picker sits under the prompt box and
  shows only when the user can create in two or more workspaces. It defaults
  to Default; `/?workspace=<id>` preselects one.
- The editor is no longer called a "workspace" in UI copy.

## Deploy

Run `node scripts/migrate-workspaces.mjs` (additive, idempotent) **before**
the code deploys: the app selects the new columns.
