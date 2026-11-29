-- Workspaces: named, shareable groups of projects.
-- Additive (plus re-creating its own projects.workspace_id reference);
-- idempotent; safe on a live database and with older code
-- still serving (it ignores these columns, and the projects it creates get
-- workspace_id NULL = the owner's Default workspace, which has no row).
-- Run with scripts/migrate-workspaces.mjs BEFORE the code that reads them deploys.

CREATE TABLE IF NOT EXISTS "workspaces" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" text NOT NULL,
  "name" text NOT NULL,
  "members_can_create" boolean DEFAULT true NOT NULL,
  "editors_can_push" boolean DEFAULT false NOT NULL,
  "editors_manage_backend" boolean DEFAULT false NOT NULL,
  "share_owner_credits" boolean DEFAULT false NOT NULL,
  "shared_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "workspaces_owner_id_idx" ON "workspaces" USING btree ("owner_id");

CREATE TABLE IF NOT EXISTS "workspace_members" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "user_id" text,
  "invited_email" text NOT NULL,
  "role" text DEFAULT 'editor' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "invited_by" text NOT NULL,
  "invited_at" timestamp DEFAULT now() NOT NULL,
  "accepted_at" timestamp,
  "revoked_at" timestamp
);
CREATE UNIQUE INDEX IF NOT EXISTS "workspace_members_workspace_email_unique" ON "workspace_members" USING btree ("workspace_id", "invited_email");
CREATE INDEX IF NOT EXISTS "workspace_members_workspace_id_idx" ON "workspace_members" USING btree ("workspace_id");
CREATE INDEX IF NOT EXISTS "workspace_members_user_id_idx" ON "workspace_members" USING btree ("user_id");
CREATE INDEX IF NOT EXISTS "workspace_members_invited_email_idx" ON "workspace_members" USING btree ("invited_email");

-- RESTRICT: the app moves a workspace's projects back to their owner's
-- Default (turning off the workspace's permissions on them) before deleting
-- the workspace, and the database refuses the delete if one arrived since.
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "workspace_id" uuid;
-- (Re)create the reference, so a database that got an earlier draft of this
-- migration (ON DELETE SET NULL) ends up with RESTRICT too.
-- One statement, so there's never a moment without the reference (the
-- runner commits each statement on its own).
ALTER TABLE "projects"
  DROP CONSTRAINT IF EXISTS "projects_workspace_id_fkey",
  DROP CONSTRAINT IF EXISTS "projects_workspace_id_workspaces_id_fk",
  ADD CONSTRAINT "projects_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT;
ALTER TABLE "projects" ADD COLUMN IF NOT EXISTS "created_by" text;
CREATE INDEX IF NOT EXISTS "projects_workspace_id_idx" ON "projects" USING btree ("workspace_id");
