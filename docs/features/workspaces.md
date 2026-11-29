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
  `managed_by_workspace`) for projects in a workspace. They are also copied
  onto each project's own columns when they change, when a project moves in
  and when one is created there, so code that reads the row directly (an
  older deployment still serving during a rollout) agrees. "Share my
  subscription" is not offered for workspaces.
- **Leaving a workspace** (moved to Default, or the workspace deleted) turns
  the project's own switches off: the workspace's permissions don't stay
  behind. The owner can turn them on again from the project's share sheet.
- **Mirror races**: after creating a project in a workspace or moving one in,
  a second statement re-copies the switches from the workspace
  (`resyncWorkspaceSwitches`), which closes the window for a switch change
  committing concurrently (a microseconds-wide in-server interleaving
  remains, as it does for the INSERT itself; it only matters to an older
  deployment reading the mirror).
- **Limits under concurrency**: count and insert are separate statements, so
  after inserting, a create re-counts the owner's live projects and deletes
  itself if over (`projectWithinOwnerLimit`). Of creates that together
  overshoot, the last to re-count sees them all; under a burst two may both
  give up (the user retries).
- **Landing page**: a workspace shared with you reports what can be created
  in it on the owner's plan (`creation`), and the landing controls follow it
  (no bring-your-own-Convex, no Convex sign-in step). `/start` refuses a
  request that names a workspace unless `Sec-Fetch-Site` is `same-origin` or `none`.
- **Privacy**: only owners see invitees' email addresses and pending
  invites, on both the workspace and the project share sheet.
- **Moving**: only a project's owner moves it, and only between workspaces
  they own (a project never changes owner). Workspaces shared with you are
  never a destination.
- **Deleting a workspace** moves its projects back to the owner's Default
  with its permissions turned off; members lose access. The FK is `ON DELETE
  RESTRICT`, so a project that arrived between that move and the delete
  makes the delete fail and the route goes round again.

## Sandboxes and personal credentials

A workspace that has ever had a member is **shared, for good**
(`workspaces.shared_at`), like a project (`projects.shared_at`):

- The first invite marks the workspace, then every project in it, shared
  before the member row is written (`markWorkspaceShared`).
- A project created in a shared workspace is shared from birth (its
  `shared_at` is read from the workspace inside the INSERT).
- Moving a project into a shared workspace secures it first (purges the
  sandbox, fail-closed), exactly like a project's first invite, after the
  owner confirms. The move's own UPDATE also copies the workspace's
  `shared_at`, so a share that lands between the check and the write still
  marks the project.
- Sandboxes aren't purged at invite time (a workspace may hold many):
  `requireProjectAccess` secures each project before a member's first
  request to it, as it already did for projects shared before tracking.
- The credential claim (`claimSandboxForCredential`) also refuses while the
  project's workspace is shared, closing the window between marking the
  workspace and marking its projects; `withPersonalSandboxCredential`'s
  member check covers workspace member rows too.

## UI

- Nothing about workspaces shows until a user has a second one: the
  projects page has one quiet "New workspace" button (projects shared with
  them on their own stay in the one list, as before). With several, it shows tabs (Default, owned,
  shared with you, "Shared with you" for one-off shares), a Manage button,
  and "Move to" in a project's menu.
- The landing page's ghost workspace picker sits under the prompt box and
  shows only when the user can create in two or more workspaces. It defaults
  to Default; `/?workspace=<id>` preselects one.
- The editor is no longer called a "workspace" in UI copy.

## Deploy

Run `node scripts/migrate-workspaces.mjs` (additive, idempotent) **before**
the code deploys: the app selects the new columns.
