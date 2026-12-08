import { pgTable, uuid, timestamp, text, jsonb, integer, bigint, uniqueIndex, index, boolean, primaryKey } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  userId: text('user_id').notNull(), // Clerk user id
  platform: text('platform').notNull().default('web'), // 'web' | 'swift' | 'sandboxed-web' | 'mobile' | 'multiplatform'
  // Which agent backend drives this project: 'botflow' (our agent) or
  // 'claude-code' (Anthropic's Claude Code subprocess). Sticky per project.
  agentBackend: text('agent_backend').notNull().default('botflow'),
  // The active conversation segment. When a user switches agent backends we
  // mint a new uuid here so the new agent reads a clean slate (older messages
  // stay in the DB under their old segment_id for UI display).
  currentSegmentId: uuid('current_segment_id'),
  // Preferred model for this project — a ModelId (see src/lib/agent/models.ts);
  // legacy values are mapped forward by resolveModelId() at read time.
  model: text('model').notNull().default('gpt-6-luna'),
  // Snapshot URLs for project thumbnails and HTML captures
  thumbnailUrl: text('thumbnail_url'),
  htmlSnapshotUrl: text('html_snapshot_url'),
  // UploadThing file keys for deletion (format: "fileKey" from uploadthing)
  thumbnailKey: text('thumbnail_key'),
  htmlSnapshotKey: text('html_snapshot_key'),
  // Swift simulator screenshots — the "last seen" frame per device family,
  // shown blurred in the stopped preview state. One file kept per device.
  swiftScreenshotIphoneUrl: text('swift_screenshot_iphone_url'),
  swiftScreenshotIphoneKey: text('swift_screenshot_iphone_key'),
  swiftScreenshotIpadUrl: text('swift_screenshot_ipad_url'),
  swiftScreenshotIpadKey: text('swift_screenshot_ipad_key'),
  // Convex backend integration (for web and multiplatform projects)
  convexProjectId: text('convex_project_id'),       // Convex platform project ID
  convexDeploymentId: text('convex_deployment_id'), // Deployment name (e.g., "happy-otter-123")
  convexDeployUrl: text('convex_deploy_url'),       // VITE_CONVEX_URL value
  convexDeployKey: text('convex_deploy_key'),       // Deploy key for pushing functions
  // GitHub repository integration
  githubRepoOwner: text('github_repo_owner'),         // GitHub username or org
  githubRepoName: text('github_repo_name'),           // Repository name
  githubDefaultBranch: text('github_default_branch').default('main'), // Default branch
  githubLastPushedSha: text('github_last_pushed_sha'), // Last commit SHA pushed to GitHub (webcontainer flow)
  // Sandbox GitHub flow: 'autonomous' | 'manual' | 'ask-each-time'. Null = the agent
  // hasn't yet asked the user how they want commits handled. Drives whether
  // git_* tool descriptions instruct the agent to commit/push on its own.
  gitAutonomy: text('git_autonomy'),
  // User-managed Convex backend (BYO Convex)
  userConvexUrl: text('user_convex_url'),
  userConvexDeployKey: text('user_convex_deploy_key'),
  backendType: text('backend_type').notNull().default('none'), // 'platform' | 'user' | 'muhkoo' | 'none'
  // MuhKoo backend integration (platform-owned edge BaaS; no BYO variant).
  // Provisioned via the MuhKoo management API (see src/lib/muhkoo-platform.ts).
  // The publishable key is browser-safe (injected as VITE_MUHKOO_KEY); the
  // secret key is the server-only hosting deploy key and is NEVER sent to the sandbox.
  muhkooAppId: text('muhkoo_app_id'),                   // MuhKoo app id (POST /api/apps)
  muhkooSlug: text('muhkoo_slug'),                      // app slug → <slug>.apps.muhkoo.dev
  muhkooPublishableKey: text('muhkoo_publishable_key'), // mk_*_pk_* — VITE_MUHKOO_KEY (browser-safe)
  muhkooSecretKey: text('muhkoo_secret_key'),           // mk_*_sk_* — hosting deploy key (server-only)
  muhkooHostingUrl: text('muhkoo_hosting_url'),         // https://<slug>.apps.muhkoo.dev
  // mk_*_at_* — scoped, expiring machine credential (db:read/db:write) used for
  // server-side data-plane reads. SERVER-ONLY; outlives the ~1-day platform
  // developer session, so agent table reads keep working after it lapses.
  muhkooAccessToken: text('muhkoo_access_token'),
  muhkooAccessTokenKeyId: text('muhkoo_access_token_key_id'),               // needed to revoke on renewal
  muhkooAccessTokenExpiresAt: bigint('muhkoo_access_token_expires_at', { mode: 'number' }), // Unix ms
  // Last-known-good table schema (see MuhkooSchemaCache). Keeps
  // list_muhkoo_tables answering while the developer session is lapsed —
  // schema is management-plane only, so access tokens cannot reach it.
  muhkooSchemaCache: jsonb('muhkoo_schema_cache'),
  // Cloudflare Pages deployment
  cloudflareProjectName: text('cloudflare_project_name'),
  cloudflareDeploymentUrl: text('cloudflare_deployment_url'),
  // User custom domain (Pro/Max only) — legacy CNAME approach (webcontainer flow)
  customDomain: text('custom_domain'),
  customDomainStatus: text('custom_domain_status'), // 'pending' | 'active' | 'error'
  // Managed domain assignment (Pro/Max) — new approach where Botflow controls the CF zone
  managedDomainId: uuid('managed_domain_id'),
  managedDomainHostname: text('managed_domain_hostname'), // e.g. "www.myapp.com"
  // Convex Auth — set to true after setupAuth runs successfully
  authConfigured: boolean('auth_configured').notNull().default(false),
  // Public sharing — a project can only be public if it is deployed (Cloudflare
  // Pages). On a public deploy we tar the project source (no node_modules) and
  // store it in UploadThing; the read-only public viewer + "use as template"
  // fork both read from this bundle. Cleared (and the UT object deleted) when
  // the project is made private.
  isPublic: boolean('is_public').notNull().default(false),
  publicSlug: text('public_slug'), // human-readable unique URL slug, nullable
  publicDescription: text('public_description'), // optional short description shown on showcase
  publicSourceUrl: text('public_source_url'),     // UploadThing URL of the source bundle (.tar.gz)
  publicSourceKey: text('public_source_key'),     // UploadThing key, for deletion on unpublish/replace
  // Transient: when set, the project's sandbox seeds by extracting this bundle
  // (a forked public project's source) on first boot instead of cloning a
  // template. Cleared once the seed runs.
  seedBundleUrl: text('seed_bundle_url'),
  starCount: integer('star_count').notNull().default(0),
  forkedFromProjectId: uuid('forked_from_project_id'),
  publishedAt: timestamp('published_at'),
  lastOpened: timestamp('last_opened').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  // ─── Sharing switches (share sheet, owner-set; plan §7) ───────────────────
  /** Collaborators' platform-metered turns bill the OWNER's credits, and
   *  model-tier access follows the OWNER's tier. Off → collaborators use
   *  their own credits + tier (sharing decision 2026-07-06). */
  shareOwnerCredits: boolean('share_owner_credits').notNull().default(false),
  /** Editors may open the Convex database dashboard and read/write backend
   *  (deployment) env vars — off by default because these expose the Convex
   *  admin/deploy key + deployment secrets (sharing decision 2026-07-06). */
  editorsManageBackend: boolean('editors_manage_backend').notNull().default(false),
  /** Editors may git commit/push via the project's linked GitHub repo. */
  editorsCanPush: boolean('editors_can_push').notNull().default(false),
  /** Collaborators' OAuth-model turns may resolve to the OWNER's Claude/Codex
   *  account. Honored ONLY when SHARING_ALLOW_OWNER_OAUTH is also set
   *  platform-wide (TOS escape hatch, plan §5.1) — enforced at credential
   *  resolution, never trusted from the client. */
  shareOwnerOauth: boolean('share_owner_oauth').notNull().default(false),
  /** First time anyone besides the owner was invited. Sticky: never cleared,
   *  because a sandbox someone else could use is never trusted again with a
   *  personal credential (src/lib/sandbox-credentials.ts). */
  sharedAt: timestamp('shared_at'),
  /** Whether the sandbox may hold a personal credential (Codex sign-in):
   *  'none' | 'present'. NULL = unknown, treated like 'present'. Deliberately
   *  NO database default: only code that tracks this column may claim a new
   *  project is clean, so rows written by an older deployment stay unknown. */
  sandboxCredentials: text('sandbox_credentials').$defaultFn(() => 'none'),
  /** Set while a personal-credential write that was cleared to run may still
   *  be in flight (longer than any route can live), cleared when it ends.
   *  Nobody else is admitted while it's in the future. */
  credentialWriteUntil: timestamp('credential_write_until'),
  // ─── Workspaces (src/lib/workspaces.ts) ───────────────────────────────────
  /** The workspace this project lives in. NULL = its owner's Default
   *  workspace, which has no row: it is private and can't be shared. A
   *  workspace's owner always owns every project in it (projects.userId).
   *  RESTRICT: a workspace is deleted only after its projects have been moved
   *  out by code that also turns their switches off (never by the FK). */
  workspaceId: uuid('workspace_id').references(() => workspaces.id, { onDelete: 'restrict' }),
  /** Clerk id of whoever created the project. Differs from userId when a
   *  workspace member created it in someone else's workspace. NULL on
   *  projects created before workspaces (the owner). */
  createdBy: text('created_by'),
  // Soft delete — null means active. Set for Pro/Max users on delete; Free = immediate hard delete.
  deletedAt: timestamp('deleted_at'),
  // ─── Reaper / lifecycle fields ────────────────────────────────────────────
  // Which template seeds this project's sandbox if it ever needs to be recreated
  // empty after a true 404 from Vercel. 'swift' | 'viteConvex' | 'vite' | null.
  // Null means "don't auto-reseed" (preserves prior behavior for legacy rows).
  sandboxTemplate: text('sandbox_template'),
  // Which sandbox backend hosts this project's persistent sandbox:
  // 'vercel' (Vercel Sandbox) | 'sandbox-host' (self-hosted Firecracker
  // microVM service). Stamped at project creation — free-tier owners get
  // 'sandbox-host' when the service is configured; existing rows default to
  // 'vercel' until moved by scripts/migrate-free-projects-to-sandbox-host.mjs.
  sandboxProvider: text('sandbox_provider').notNull().default('vercel'),
  // Last time anything ran a command against this project's Vercel sandbox.
  // Drives the reaper's "authoring idle" clock. Distinct from lastOpened, which
  // tracks UI session opens (cheaper to update).
  lastSandboxActivityAt: timestamp('last_sandbox_activity_at'),
  // Set when the project's owner is on the free tier (after a paid → free
  // downgrade, or at project creation if owner was free). Reaper's idle clock
  // = max(lastSandboxActivityAt, becameReapableAt). Cleared on upgrade.
  becameReapableAt: timestamp('became_reapable_at'),
  // Reap state machine. See src/lib/reaper/policy.ts.
  // 'active' | 'warned_90d' | 'warned_104d' | 'archived' | 'deleted'
  reapStage: text('reap_stage').notNull().default('active'),
  lastReapWarningSentAt: timestamp('last_reap_warning_sent_at'),
  // Liveness signal for managed-Convex projects: function-call count over the
  // last 30 days, refreshed by the reaper before deciding to act.
  convexCallsLast30d: bigint('convex_calls_last_30d', { mode: 'number' }),
  convexCallsCheckedAt: timestamp('convex_calls_checked_at'),
  // ─── Convex usage guardrails (managed backends) ───────────────────────────
  // Populated by /api/cron/convex-usage. See src/lib/convex-usage/policy.ts
  // for the status machine; 'migrating' | 'transferred' are owned by the BYOC
  // transfer flow (Phase 3).
  // 'active' | 'warned' | 'paused' | 'migrating' | 'transferred'
  convexStatus: text('convex_status').notNull().default('active'),
  convexPausedAt: timestamp('convex_paused_at'),
  convexPauseReason: text('convex_pause_reason'), // 'usage_spike' | 'abuse' | 'spend_cap'
  // ms cursor into the deployment's stream_function_logs admin endpoint —
  // where the usage poller resumes counting from.
  convexUsageCursor: bigint('convex_usage_cursor', { mode: 'number' }),
  // ─── Stripe Connect (Express) ─────────────────────────────────────────────
  // See drizzle/0017_add_stripe_integration.sql + src/lib/stripe.ts.
  // Each project is one Express connected account per mode. Test account is
  // created silently on initializeStripePayments; live account is created
  // lazily on first Live-toggle and runs through Stripe-hosted KYC.
  stripeTestAccountId: text('stripe_test_account_id'),
  stripeLiveAccountId: text('stripe_live_account_id'),
  stripePaymentMode: text('stripe_payment_mode').notNull().default('test'), // 'test' | 'live'
  stripeEnabled: boolean('stripe_enabled').notNull().default(false),
  // Per-project HMAC used when the platform forwards normalized webhook
  // events into the project's Convex HTTP endpoint. Generated at init.
  stripeWebhookSecret: text('stripe_webhook_secret'),
  // ─── RevenueCat (iOS in-app purchases) ────────────────────────────────────
  // See drizzle/0023_add_revenuecat_integration.sql + src/lib/revenuecat.ts.
  // BYO model: the user links their own RevenueCat account; we provision
  // products/entitlements via their secret key and read entitlement state via
  // webhooks. The payments tab hosts the entire connection flow (no modal):
  //   'none'       — not set up
  //   'connecting' — the agent enabled it; the tab is showing the setup wizard
  //   'connected'  — keys verified; the tab shows the link-out dashboard page
  revenuecatStatus: text('revenuecat_status').notNull().default('none'),
  revenuecatProjectId: text('revenuecat_project_id'),
  // Per-project HMAC for the Botflow→Convex webhook fan-out (mirrors
  // stripeWebhookSecret). Generated when the project is enabled.
  revenuecatWebhookSecret: text('revenuecat_webhook_secret'),
  revenuecatEnvironment: text('revenuecat_environment').notNull().default('sandbox'), // 'sandbox' | 'production'
  // Outcome of the last scaffoldRevenueCatIntoProject run, so the payments tab
  // can surface backend health (receiver files / Convex env / route mounted)
  // instead of showing all-green while deliveries have nowhere to land.
  // See drizzle/0005_revenuecat_scaffold_state.sql.
  revenuecatScaffoldState: jsonb('revenuecat_scaffold_state').$type<RevenueCatScaffoldState>(),
}, (t) => ({
  stripeTestAccountIdIdx: index('projects_stripe_test_account_id_idx').on(t.stripeTestAccountId),
  stripeLiveAccountIdIdx: index('projects_stripe_live_account_id_idx').on(t.stripeLiveAccountId),
  // These exist in the live DB but were previously missing from the schema.
  // publicSlugUnique in particular enforces slug uniqueness — keep it defined
  // here so it isn't dropped by a schema sync.
  becameReapableAtIdx: index('projects_became_reapable_at_idx').on(t.becameReapableAt),
  isPublicIdx: index('projects_is_public_idx').on(t.isPublic),
  publicSlugUnique: uniqueIndex('projects_public_slug_unique').on(t.publicSlug),
  reapStageIdx: index('projects_reap_stage_idx').on(t.reapStage),
  starCountIdx: index('projects_star_count_idx').on(t.starCount),
  workspaceIdIdx: index('projects_workspace_id_idx').on(t.workspaceId),
}));

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;

// ─── Convex usage buckets (managed backends) ────────────────────────────────
// One row per (project, UTC day) of counted function calls, written by
// /api/cron/convex-usage and pruned past ~35 days. Rolled up into
// projects.convexCallsLast30d; also feeds the usage sparkline in the
// backends portal (Phase 3).
export const convexUsageDaily = pgTable('convex_usage_daily', {
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** UTC day, 'YYYY-MM-DD'. */
  day: text('day').notNull(),
  calls: bigint('calls', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectDayPk: primaryKey({ columns: [t.projectId, t.day] }),
  dayIdx: index('convex_usage_daily_day_idx').on(t.day),
}));

export type ConvexUsageDaily = typeof convexUsageDaily.$inferSelect;

// ─── Project sharing (docs/features/project-sharing-plan.md §3) ─────────────
// One row per (project, invited person), including invitees who haven't
// signed up yet. The OWNER is NOT a member row — projects.userId stays the
// single source of ownership truth; requireProjectAccess checks owner first,
// then membership.
export const projectMembers = pgTable('project_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** Clerk user id; NULL while the invite is pending signup. */
  userId: text('user_id'),
  /** Normalized (lowercased, trimmed) email the invite targeted. Used only
   *  for the pending window + audit; authorization reads use userId. */
  invitedEmail: text('invited_email').notNull(),
  role: text('role').notNull().default('editor'), // 'editor' (owner is projects.userId)
  status: text('status').notNull().default('pending'), // 'pending' | 'active' | 'revoked'
  /** % of the owner's monthly token allowance this member may consume on the
   *  platform-metered path. Column lands now; enforcement lands with
   *  proxy-side metering (plan §5.1). */
  tokenCapPct: integer('token_cap_pct').notNull().default(25),
  /** Clerk id of the inviter (the owner). */
  invitedBy: text('invited_by').notNull(),
  invitedAt: timestamp('invited_at').defaultNow().notNull(),
  acceptedAt: timestamp('accepted_at'),
  revokedAt: timestamp('revoked_at'),
}, (t) => ({
  // Re-inviting a revoked email flips the row back rather than duplicating.
  projectEmailUnique: uniqueIndex('project_members_project_email_unique').on(t.projectId, t.invitedEmail),
  projectIdIdx: index('project_members_project_id_idx').on(t.projectId),
  userIdIdx: index('project_members_user_id_idx').on(t.userId),
  // Pending-claim lookup at signup/login is by email.
  invitedEmailIdx: index('project_members_invited_email_idx').on(t.invitedEmail),
}));

export type ProjectMember = typeof projectMembers.$inferSelect;
export type NewProjectMember = typeof projectMembers.$inferInsert;

// ─── Workspaces (src/lib/workspaces.ts) ─────────────────────────────────────
// A named group of projects that can be shared as a whole. Every user also
// has a Default workspace that has NO row (projects.workspace_id IS NULL):
// it is private and can't be shared or renamed. The owner of a workspace owns
// every project in it, including ones members created.
export const workspaces = pgTable('workspaces', {
  id: uuid('id').primaryKey().defaultRandom(),
  /** Clerk user id. */
  ownerId: text('owner_id').notNull(),
  name: text('name').notNull(),
  // ─── Workspace-wide permissions (owner-set) ───────────────────────────────
  /** Members may create projects in this workspace (owned by the owner,
   *  counted against the owner's plan). */
  membersCanCreate: boolean('members_can_create').notNull().default(true),
  // These replace the per-project share switches of the same names for every
  // project in the workspace (applied in requireProjectAccess).
  editorsCanPush: boolean('editors_can_push').notNull().default(false),
  editorsManageBackend: boolean('editors_manage_backend').notNull().default(false),
  shareOwnerCredits: boolean('share_owner_credits').notNull().default(false),
  /** First time anyone besides the owner was invited. Sticky, like
   *  projects.shared_at: every project created in or moved into it is
   *  treated as shared. */
  sharedAt: timestamp('shared_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  ownerIdIdx: index('workspaces_owner_id_idx').on(t.ownerId),
}));

export type Workspace = typeof workspaces.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;

// One row per (workspace, invited person); same lifecycle as project_members.
// Active members can open every project in the workspace as editors.
export const workspaceMembers = pgTable('workspace_members', {
  id: uuid('id').primaryKey().defaultRandom(),
  workspaceId: uuid('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
  /** Clerk user id; NULL while the invite is pending signup. */
  userId: text('user_id'),
  /** Normalized (lowercased, trimmed) email the invite targeted. */
  invitedEmail: text('invited_email').notNull(),
  role: text('role').notNull().default('editor'), // 'editor' (owner is workspaces.ownerId)
  status: text('status').notNull().default('pending'), // 'pending' | 'active' | 'revoked'
  invitedBy: text('invited_by').notNull(),
  invitedAt: timestamp('invited_at').defaultNow().notNull(),
  acceptedAt: timestamp('accepted_at'),
  revokedAt: timestamp('revoked_at'),
}, (t) => ({
  workspaceEmailUnique: uniqueIndex('workspace_members_workspace_email_unique').on(t.workspaceId, t.invitedEmail),
  workspaceIdIdx: index('workspace_members_workspace_id_idx').on(t.workspaceId),
  userIdIdx: index('workspace_members_user_id_idx').on(t.userId),
  invitedEmailIdx: index('workspace_members_invited_email_idx').on(t.invitedEmail),
}));

export type WorkspaceMember = typeof workspaceMembers.$inferSelect;
export type NewWorkspaceMember = typeof workspaceMembers.$inferInsert;

// Per-file version history for INSTRUMENTED writes (editor saves + Botflow
// agent write tools) — the conflict-safety backstop (plan §6.5). In-sandbox
// writes (CC/OpenCode/terminal/build) are not captured; restore UIs must say
// "instrumented writes only". Hash-deduped; capped per file in code.
export const projectFileVersions = pgTable('project_file_versions', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  content: text('content').notNull(),
  hash: text('hash').notNull(), // sha256 hex of content
  size: integer('size').notNull(),
  actorType: text('actor_type').notNull(), // 'user' | 'agent' | 'system'
  actorUserId: text('actor_user_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  projectPathCreatedIdx: index('project_file_versions_project_path_created_idx')
    .on(t.projectId, t.path, t.createdAt),
}));

export type ProjectFileVersion = typeof projectFileVersions.$inferSelect;
export type NewProjectFileVersion = typeof projectFileVersions.$inferInsert;

// Project stars — join table for public project stars
export const projectStars = pgTable('project_stars', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(), // Clerk user id of the starrer
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  projectUserUnique: uniqueIndex('project_stars_project_user_unique').on(t.projectId, t.userId),
  projectIdIdx: index('project_stars_project_id_idx').on(t.projectId),
  userIdIdx: index('project_stars_user_id_idx').on(t.userId),
}));

export type ProjectStar = typeof projectStars.$inferSelect;
export type NewProjectStar = typeof projectStars.$inferInsert;

// Agent threads. Each row is one conversation with its own agent process in
// the project's sandbox (docs/features/multi-agent-threads.md). The table keeps
// its historical name; "thread" and "chat session" are the same thing.
export const chatSessions = pgTable('chat_sessions', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** From the first user message; renameable. Null until the first message. */
  title: text('title'),
  /** User who created the thread (null on backfilled threads). */
  createdBy: text('created_by'),
  /** Per-thread model. Null on legacy rows → falls back to projects.model. */
  model: text('model'),
  /** Active conversation segment inside this thread. Minted at creation; a
   *  Reset (or an agent switch that can't resume) mints a new one. */
  currentSegmentId: uuid('current_segment_id'),
  archivedAt: timestamp('archived_at'),
  lastTurnStartedAt: timestamp('last_turn_started_at'),
  lastTurnEndedAt: timestamp('last_turn_ended_at'),
  /** Set when the last turn ended in an error (red status); cleared on the next turn. */
  lastTurnError: text('last_turn_error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('chat_sessions_project_id_idx').on(t.projectId),
}));

/** Per-user "last looked at this thread" — drives the unread dot. */
export const chatThreadViews = pgTable('chat_thread_views', {
  threadId: uuid('thread_id').notNull().references(() => chatSessions.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  lastViewedAt: timestamp('last_viewed_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.threadId, t.userId] }),
}));

/**
 * Per-thread message queue (multi-agent threads, Phase 2). A message sent to a
 * thread whose agent is busy waits here, visible to every project member, and
 * is started server-side — as its author — when the running turn ends.
 * Status: queued → claimed → sent | failed; cancelled when a member removes it.
 */
export const chatThreadQueue = pgTable('chat_thread_queue', {
  id: uuid('id').primaryKey().defaultRandom(),
  threadId: uuid('thread_id').notNull().references(() => chatSessions.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** Author — the turn runs (and bills) as this user. */
  userId: text('user_id').notNull(),
  /** The user UIMessage ({ id, role: 'user', parts }). */
  message: jsonb('message').notNull(),
  status: text('status').notNull().default('queued'),
  /** Why the queued turn couldn't start (status 'failed'). */
  error: text('error'),
  /** The turn this message started (status 'sent'). */
  turnId: text('turn_id'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  threadStatusIdx: index('chat_thread_queue_thread_status_idx').on(t.threadId, t.status, t.createdAt),
}));

export type ChatThreadQueueItem = typeof chatThreadQueue.$inferSelect;

// Store all messages as JSON to preserve all parts (tool-calls, data, etc.)
export const chatMessages = pgTable(
  'chat_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    sessionId: uuid('session_id').notNull().references(() => chatSessions.id, { onDelete: 'cascade' }),
    // Original message id from the client/useChat to dedupe
    messageId: text('message_id').notNull(),
    role: text('role').notNull(),
    content: jsonb('content').notNull(),
    // Conversation segment this message belongs to. Nullable for pre-migration
    // rows but backfilled to projects.current_segment_id. New messages always
    // get stamped with the project's current_segment_id at insert.
    segmentId: uuid('segment_id'),
    /** Author of a user message (null on assistant messages and legacy rows). */
    userId: text('user_id'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (t) => ({
    sessionMessageUnique: uniqueIndex('chat_messages_session_message_unique').on(t.sessionId, t.messageId),
    sessionSegmentIdx: index('chat_messages_session_segment_idx').on(t.sessionId, t.segmentId),
  })
);

export type ChatSession = typeof chatSessions.$inferSelect;
export type NewChatSession = typeof chatSessions.$inferInsert;
export type ChatMessage = typeof chatMessages.$inferSelect;
export type NewChatMessage = typeof chatMessages.$inferInsert;

// Per-user API key storage (BYOK)
export const userSettings = pgTable('user_settings', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(), // Clerk user id
  openaiApiKey: text('openai_api_key'),
  anthropicApiKey: text('anthropic_api_key'),
  moonshotApiKey: text('moonshot_api_key'),
  fireworksApiKey: text('fireworks_api_key'),
  googleApiKey: text('google_api_key'),
  // Claude Code OAuth (takes priority over anthropicApiKey for Anthropic models)
  claudeOAuthAccessToken: text('claude_oauth_access_token'),
  claudeOAuthRefreshToken: text('claude_oauth_refresh_token'),
  claudeOAuthExpiresAt: bigint('claude_oauth_expires_at', { mode: 'number' }), // Unix ms
  // ChatGPT Codex OAuth
  codexOAuthAccessToken: text('codex_oauth_access_token'),
  codexOAuthRefreshToken: text('codex_oauth_refresh_token'),
  codexOAuthExpiresAt: bigint('codex_oauth_expires_at', { mode: 'number' }),
  codexOAuthAccountId: text('codex_oauth_account_id'),
  // GitHub OAuth
  githubAccessToken: text('github_access_token'),
  githubUsername: text('github_username'),
  githubAvatarUrl: text('github_avatar_url'),
  // Convex OAuth
  convexOAuthAccessToken: text('convex_oauth_access_token'),
  convexOAuthRefreshToken: text('convex_oauth_refresh_token'),
  convexOAuthExpiresAt: bigint('convex_oauth_expires_at', { mode: 'number' }),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  userUnique: uniqueIndex('user_settings_user_unique').on(t.userId),
}));

export type UserSettings = typeof userSettings.$inferSelect;
export type NewUserSettings = typeof userSettings.$inferInsert;

// Cloud backup tables for project files
export const projectFiles = pgTable('project_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  content: text('content').notNull(),
  hash: text('hash').notNull(),
  size: integer('size').notNull(),
  mimeType: text('mime_type'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectPathUnique: uniqueIndex('project_files_project_path_unique').on(t.projectId, t.path),
  projectIdIdx: index('project_files_project_id_idx').on(t.projectId),
  hashIdx: index('project_files_hash_idx').on(t.hash),
}));

export type ProjectFile = typeof projectFiles.$inferSelect;
export type NewProjectFile = typeof projectFiles.$inferInsert;

export const projectAssets = pgTable('project_assets', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  path: text('path').notNull(),
  uploadThingUrl: text('upload_thing_url').notNull(),
  uploadThingKey: text('upload_thing_key').notNull(),
  hash: text('hash').notNull(),
  size: integer('size').notNull(),
  mimeType: text('mime_type'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectPathUnique: uniqueIndex('project_assets_project_path_unique').on(t.projectId, t.path),
  projectIdIdx: index('project_assets_project_id_idx').on(t.projectId),
}));

export type ProjectAsset = typeof projectAssets.$inferSelect;
export type NewProjectAsset = typeof projectAssets.$inferInsert;

export const projectSyncManifests = pgTable('project_sync_manifests', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  fileManifest: jsonb('file_manifest').notNull(),
  totalFiles: integer('total_files').notNull().default(0),
  totalSize: bigint('total_size', { mode: 'number' }).notNull().default(0),
  lastSyncAt: timestamp('last_sync_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  projectUnique: uniqueIndex('project_sync_manifests_project_unique').on(t.projectId),
  projectIdIdx: index('project_sync_manifests_project_id_idx').on(t.projectId),
}));

export type ProjectSyncManifest = typeof projectSyncManifests.$inferSelect;
export type NewProjectSyncManifest = typeof projectSyncManifests.$inferInsert;

// Project environment variables (user-defined, stored in database)
export const projectEnvVars = pgTable('project_env_vars', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),           // Variable name (e.g., "API_KEY")
  value: text('value').notNull(),       // Variable value
  isSecret: boolean('is_secret').notNull().default(false), // Flag for sensitive values (masked in UI)
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectKeyUnique: uniqueIndex('project_env_vars_project_key_unique').on(t.projectId, t.key),
  projectIdIdx: index('project_env_vars_project_id_idx').on(t.projectId),
}));

export type ProjectEnvVar = typeof projectEnvVars.$inferSelect;
export type NewProjectEnvVar = typeof projectEnvVars.$inferInsert;

// Pending git commits: committed locally, not yet pushed to GitHub
export const pendingGitCommits = pgTable('pending_git_commits', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  message: text('message').notNull(),
  // Snapshot of changed files at commit time: { path: content (text) | null (deleted) }
  filesSnapshot: jsonb('files_snapshot').notNull().$type<Record<string, string | null>>(),
  // SHA of the tree before this commit (from lastPushedSha at commit time)
  baseSha: text('base_sha'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('pending_git_commits_project_id_idx').on(t.projectId),
}));

export type PendingGitCommit = typeof pendingGitCommits.$inferSelect;
export type NewPendingGitCommit = typeof pendingGitCommits.$inferInsert;

// Chat images: files attached to chat messages, stored in UploadThing
export const chatImages = pgTable('chat_images', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  uploadThingUrl: text('upload_thing_url').notNull(),
  uploadThingKey: text('upload_thing_key').notNull(),
  filename: text('filename'),
  size: integer('size'),
  mediaType: text('media_type'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('chat_images_project_id_idx').on(t.projectId),
}));

export type ChatImage = typeof chatImages.$inferSelect;
export type NewChatImage = typeof chatImages.$inferInsert;

// OAuth provider credential requests — created by the agent's setupOAuthProvider
// tool call; resolved when the user fills in the modal in the workspace UI.
export const oauthProviderRequests = pgTable('oauth_provider_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** Thread whose agent raised this request (drives its "needs input" status). */
  threadId: uuid('thread_id'),
  /** Auth.js provider id: 'google' | 'github' | 'microsoft-entra-id' | 'apple'. */
  provider: text('provider').notNull(),
  /** 'pending' → modal is open. 'completed' → credentials saved. 'dismissed' → user cancelled. */
  status: text('status').notNull().default('pending'),
  /** The .convex.site URL shown to the user in the modal as the redirect URI. */
  convexSiteUrl: text('convex_site_url'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('oauth_provider_requests_project_id_idx').on(t.projectId),
  // At most one ACTIVE request per project ('pending' or the in-flight
  // 'completing' claim) — the atomic "one open modal" invariant. Including
  // 'completing' prevents a new request from coexisting with an in-flight apply
  // (which would let a failed apply's revert-to-pending conflict and get stuck).
  onePendingPerProject: uniqueIndex('oauth_provider_requests_one_pending')
    .on(t.projectId)
    .where(sql`${t.status} in ('pending', 'completing')`),
}));

export type OAuthProviderRequest = typeof oauthProviderRequests.$inferSelect;
export type NewOAuthProviderRequest = typeof oauthProviderRequests.$inferInsert;

// Configured OAuth sign-in providers per generated app (Google, GitHub,
// Microsoft Entra ID, Apple). The actual client secret lives ONLY on the
// project's Convex deployment env (set via deploy key, never stored here) — this
// table tracks which providers are enabled so the UI can list/manage them.
// Apple is the exception: its client secret is an ES256 JWT that expires every
// ≤6 months, so we persist the signing inputs (encrypted via src/lib/secrets.ts)
// to auto-rotate it. See src/lib/oauth-providers/.
export const projectOAuthProviders = pgTable('project_oauth_providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  /** Auth.js provider id: 'google' | 'github' | 'microsoft-entra-id' | 'apple'. */
  provider: text('provider').notNull(),
  status: text('status').notNull().default('enabled'), // 'enabled' | 'disabled'
  /** The /api/auth/callback/<provider> URL registered with the provider. */
  redirectUri: text('redirect_uri'),
  // ─── Sign in with Apple — encrypted signing inputs for secret rotation ───
  appleTeamId: text('apple_team_id'),
  appleKeyId: text('apple_key_id'),
  appleServicesId: text('apple_services_id'),
  applePrivateKeyP8: text('apple_private_key_p8'), // encrypted via src/lib/secrets.ts
  secretExpiresAt: bigint('secret_expires_at', { mode: 'number' }), // unix seconds (Apple)
  configuredAt: timestamp('configured_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('project_oauth_providers_project_id_idx').on(t.projectId),
  projectProviderUnique: uniqueIndex('project_oauth_providers_project_provider_unique').on(t.projectId, t.provider),
}));

export type ProjectOAuthProvider = typeof projectOAuthProviders.$inferSelect;
export type NewProjectOAuthProvider = typeof projectOAuthProviders.$inferInsert;

// Env-var entry requests — created by the agent's requestEnvVar tool call;
// resolved when the user enters the value in the workspace modal. The agent
// picks the variable NAME and target; only the VALUE comes from the user, and
// it never flows back through the agent (it's written straight to the Vite
// .env / Convex deployment server-side).
export const envVarRequests = pgTable('env_var_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** Thread whose agent raised this request (drives its "needs input" status). */
  threadId: uuid('thread_id'),
  /** 'client' → frontend Vite .env (project_env_vars). 'server' → Convex deployment env. */
  target: text('target').notNull(),
  /** Variable name chosen by the agent, shown read-only in the modal. */
  key: text('key').notNull(),
  /** Optional agent-authored explanation rendered in the modal. */
  message: text('message'),
  /** Whether the value should be stored/displayed as a secret (client target only). */
  isSecret: boolean('is_secret').notNull().default(false),
  /** 'pending' → modal is open. 'completed' → value saved. 'dismissed' → user cancelled. */
  status: text('status').notNull().default('pending'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('env_var_requests_project_id_idx').on(t.projectId),
  // At most one ACTIVE request per project ('pending' or in-flight 'completing').
  onePendingPerProject: uniqueIndex('env_var_requests_one_pending')
    .on(t.projectId)
    .where(sql`${t.status} in ('pending', 'completing')`),
}));

export type EnvVarRequest = typeof envVarRequests.$inferSelect;
export type NewEnvVarRequest = typeof envVarRequests.$inferInsert;

// In-chat questions surfaced by the agent (via the askQuestion tool) and
// resolved by the user clicking an option in the agent panel. Used as the
// async-handshake channel for the Claude Code bridge path; the Botflow path
// resolves the tool client-side via addToolOutput and doesn't depend on this
// table, but writes to it for cross-agent visibility.
export const chatQuestions = pgTable('chat_questions', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** Identifier of the conversation segment this question belongs to. */
  segmentId: uuid('segment_id'),
  /** Thread that asked — drives that thread's "needs input" status. */
  threadId: uuid('thread_id'),
  /** Identifier supplied by the agent's tool call so the bridge can match the answer back. */
  toolCallId: text('tool_call_id').notNull(),
  /** Array of UserInputQuestion objects: { id, header, question, options[], multiSelect? }. */
  questions: jsonb('questions').notNull(),
  /** 'pending' → not yet answered. 'answered' → user picked. 'dismissed' → user skipped or agent stopped. */
  status: text('status').notNull().default('pending'),
  /** User's answer: { questionId: { selectedIds[], text? } } once status === 'answered'. */
  answer: jsonb('answer'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('chat_questions_project_id_idx').on(t.projectId),
  toolCallIdIdx: index('chat_questions_tool_call_id_idx').on(t.toolCallId),
}));

export type ChatQuestion = typeof chatQuestions.$inferSelect;
export type NewChatQuestion = typeof chatQuestions.$inferInsert;

// Usage tracking for subscription tier enforcement
// One row per (userId, period, model) — upserted on every agent call completion
export const usageRecords = pgTable('usage_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),
  // Billing period in YYYY-MM format, e.g. "2026-03"
  period: text('period').notNull(),
  // Model id as used in MODEL_CONFIGS, e.g. "claude-sonnet-5"
  model: text('model').notNull(),
  tokensIn: bigint('tokens_in', { mode: 'number' }).notNull().default(0),
  tokensOut: bigint('tokens_out', { mode: 'number' }).notNull().default(0),
  // Prompt cache: tokens served from cache (cheaper) and tokens written to cache
  cachedTokensRead: bigint('cached_tokens_read', { mode: 'number' }).notNull().default(0),
  cachedTokensWrite: bigint('cached_tokens_write', { mode: 'number' }).notNull().default(0),
  // Credits consumed (MiniMax-equivalent tokens) — computed from raw tokens × model multiplier
  credits: bigint('credits', { mode: 'number' }).notNull().default(0),
  // Cumulative agent turns in this period (all models combined tracked separately)
  agentTurns: integer('agent_turns').notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  userPeriodModelUnique: uniqueIndex('usage_records_user_period_model_unique').on(t.userId, t.period, t.model),
  userIdIdx: index('usage_records_user_id_idx').on(t.userId),
  periodIdx: index('usage_records_period_idx').on(t.period),
}));

export type UsageRecord = typeof usageRecords.$inferSelect;
export type NewUsageRecord = typeof usageRecords.$inferInsert;

// ─── Managed Domains ────────────────────────────────────────────────────────
// Domains the user has transferred to Botflow's Cloudflare account.
// Botflow controls the zone (NS records point at CF) and we expose DNS record
// management. Pro/Max only.
export const userDomains = pgTable('user_domains', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: text('user_id').notNull(),                    // Clerk user id
  apexDomain: text('apex_domain').notNull(),            // e.g. "myapp.com"
  cfZoneId: text('cf_zone_id'),                         // Cloudflare zone id
  status: text('status').notNull().default('pending_ns'), // 'pending_ns' | 'active' | 'error'
  nameservers: jsonb('nameservers').$type<string[]>(),  // CF nameservers user needs to set
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  userApexUnique: uniqueIndex('user_domains_user_apex_unique').on(t.userId, t.apexDomain),
  userIdIdx: index('user_domains_user_id_idx').on(t.userId),
}));

export type UserDomain = typeof userDomains.$inferSelect;
export type NewUserDomain = typeof userDomains.$inferInsert;

// Individual DNS records within a managed domain's zone. Cached locally for
// fast list views; CF remains the source of truth on writes.
export const domainDnsRecords = pgTable('domain_dns_records', {
  id: uuid('id').primaryKey().defaultRandom(),
  domainId: uuid('domain_id').notNull().references(() => userDomains.id, { onDelete: 'cascade' }),
  cfRecordId: text('cf_record_id'),
  type: text('type').notNull(),       // 'A' | 'AAAA' | 'CNAME' | 'MX' | 'TXT' | 'NS'
  name: text('name').notNull(),       // e.g. "www", "@", "mail"
  content: text('content').notNull(),
  ttl: integer('ttl').notNull().default(1), // 1 = auto
  priority: integer('priority'),
  proxied: boolean('proxied').notNull().default(false),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  domainIdIdx: index('domain_dns_records_domain_id_idx').on(t.domainId),
}));

export type DomainDnsRecord = typeof domainDnsRecords.$inferSelect;
export type NewDomainDnsRecord = typeof domainDnsRecords.$inferInsert;

// ─── Stripe Connect ──────────────────────────────────────────────────────────

// One row per Botflow user; drives prefill when creating their 2nd+ live
// Express account so Stripe recognizes the identity and skips re-verification.
// See drizzle/0017_add_stripe_integration.sql.
export const userStripeIdentity = pgTable('user_stripe_identity', {
  userId: text('user_id').primaryKey(),
  defaultEmail: text('default_email'),
  defaultCountry: text('default_country'),
  legalEntityType: text('legal_entity_type'), // 'individual' | 'company' | null
  lastLiveAccountId: text('last_live_account_id'),
  // OAuth-connected Stripe accounts (Standard Connect). One Botflow user
  // links their Stripe account once and reuses it across every project.
  testAccountId: text('test_account_id'),
  liveAccountId: text('live_account_id'),
  testPublishableKey: text('test_publishable_key'),
  livePublishableKey: text('live_publishable_key'),
  connectedAt: timestamp('connected_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  // Partial UNIQUE indexes: a given connected Stripe account may belong to at
  // most one Botflow user per mode. Without this, two users could OAuth-link the
  // same acct_… and inbound webhooks (resolved with .limit(1)) would route to an
  // arbitrary owner — cross-user payment/customer data leakage. NULLs excluded
  // so unconnected users don't collide.
  testAccountIdUnique: uniqueIndex('user_stripe_identity_test_account_id_unique')
    .on(t.testAccountId)
    .where(sql`${t.testAccountId} is not null`),
  liveAccountIdUnique: uniqueIndex('user_stripe_identity_live_account_id_unique')
    .on(t.liveAccountId)
    .where(sql`${t.liveAccountId} is not null`),
}));

// Short-lived state tokens for the Stripe OAuth flow. CSRF prevention + binds
// the redirect callback back to the user/project/mode that started it.
export const stripeOauthStates = pgTable('stripe_oauth_states', {
  state: text('state').primaryKey(),
  userId: text('user_id').notNull(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  mode: text('mode').notNull(), // 'test' | 'live'
  createdAt: timestamp('created_at').defaultNow().notNull(),
  expiresAt: timestamp('expires_at').notNull(),
  consumedAt: timestamp('consumed_at'),
}, (t) => ({
  expiresAtIdx: index('stripe_oauth_states_expires_at_idx').on(t.expiresAt),
}));

export type StripeOauthState = typeof stripeOauthStates.$inferSelect;
export type NewStripeOauthState = typeof stripeOauthStates.$inferInsert;

// Agent-triggered Stripe Connect modal requests. Mirrors oauthProviderRequests
// shape: agent creates pending row + polls; workspace UI polls + renders modal;
// OAuth callback flips status to 'completed' once Stripe redirects back.
export const stripeConnectRequests = pgTable('stripe_connect_requests', {
  id: uuid('id').primaryKey().defaultRandom(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** Thread whose agent raised this request (drives its "needs input" status). */
  threadId: uuid('thread_id'),
  mode: text('mode').notNull(), // 'test' | 'live'
  state: text('state').notNull(),
  authorizeUrl: text('authorize_url').notNull(),
  status: text('status').notNull().default('pending'), // 'pending' | 'completed' | 'dismissed'
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  projectIdIdx: index('stripe_connect_requests_project_id_idx').on(t.projectId),
  stateIdx: index('stripe_connect_requests_state_idx').on(t.state),
  // At most one PENDING request per project (atomic "one open modal" invariant).
  onePendingPerProject: uniqueIndex('stripe_connect_requests_one_pending')
    .on(t.projectId)
    .where(sql`${t.status} = 'pending'`),
}));

export type StripeConnectRequest = typeof stripeConnectRequests.$inferSelect;
export type NewStripeConnectRequest = typeof stripeConnectRequests.$inferInsert;

export type UserStripeIdentity = typeof userStripeIdentity.$inferSelect;
export type NewUserStripeIdentity = typeof userStripeIdentity.$inferInsert;

// Dedupe table for inbound Stripe webhook events. SETNX on event.id makes the
// handler side-effect-once across Stripe's 3-day retry window.
export const stripeWebhookEvents = pgTable('stripe_webhook_events', {
  eventId: text('event_id').primaryKey(),
  receivedAt: timestamp('received_at').defaultNow().notNull(),
});

export type StripeWebhookEvent = typeof stripeWebhookEvents.$inferSelect;
export type NewStripeWebhookEvent = typeof stripeWebhookEvents.$inferInsert;

// Platform-managed Stripe Connect webhook endpoints, provisioned via the Stripe
// API (one per mode) so delivery never depends on a hand-configured dashboard
// webhook. Stripe only returns the signing secret at creation time, so we store
// it here for the inbound webhook receiver to verify against.
export const stripeWebhookEndpoints = pgTable('stripe_webhook_endpoints', {
  mode: text('mode').primaryKey(), // 'test' | 'live'
  endpointId: text('endpoint_id').notNull(),
  secret: text('secret').notNull(),
  url: text('url').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export type StripeWebhookEndpoint = typeof stripeWebhookEndpoints.$inferSelect;
export type NewStripeWebhookEndpoint = typeof stripeWebhookEndpoints.$inferInsert;

// Durable outbox for fanning normalized Stripe events out to each project's
// Convex site. The inbound receiver records one row per (event, project) target,
// attempts delivery inline once, and ALWAYS 200s Stripe (so the shared platform
// Connect endpoint is never disabled by one user's down backend). Rows that fail
// are retried by /api/cron/retry-stripe-deliveries with backoff until delivered
// or exhausted — so a paid event is never silently lost.
export const stripeWebhookDeliveries = pgTable('stripe_webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: text('event_id').notNull(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  canonicalType: text('canonical_type').notNull(),
  mode: text('mode').notNull(), // 'test' | 'live'
  payload: text('payload').notNull(), // the exact signed JSON body
  status: text('status').notNull().default('pending'), // 'pending' | 'delivered' | 'failed' | 'exhausted'
  attempts: integer('attempts').notNull().default(0),
  // NOT NULL so a retryable row can never be stranded with a NULL the cron's
  // `nextAttemptAt <= now` predicate would skip. Always set on every transition.
  nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  // One delivery row per (event, project) — idempotency against Stripe's
  // re-delivery of the same event.id.
  eventProjectUnique: uniqueIndex('stripe_webhook_deliveries_event_project_unique').on(t.eventId, t.projectId),
  // Retry cron scans by status + due time.
  retryIdx: index('stripe_webhook_deliveries_retry_idx').on(t.status, t.nextAttemptAt),
}));

export type StripeWebhookDelivery = typeof stripeWebhookDeliveries.$inferSelect;
export type NewStripeWebhookDelivery = typeof stripeWebhookDeliveries.$inferInsert;

// Maps a Stripe object (subscription id / customer id) → the Botflow project it
// belongs to, per mode. Populated whenever we route an event that DOES carry
// metadata.botflow_project_id; used as a routing fallback for later events on
// the same object that don't (e.g. a subscription-renewal PaymentIntent, which
// doesn't inherit the subscription's metadata). Avoids silently dropping
// follow-up payment events.
export const stripeObjectProjectMap = pgTable('stripe_object_project_map', {
  mode: text('mode').notNull(), // 'test' | 'live'
  objectId: text('object_id').notNull(), // sub_… or cus_…
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  pk: uniqueIndex('stripe_object_project_map_pk').on(t.mode, t.objectId),
}));

export type StripeObjectProjectMap = typeof stripeObjectProjectMap.$inferSelect;

// ─── RevenueCat (iOS in-app purchases) ─────────────────────────────────────────

// One row per connected Botflow project. A RevenueCat project maps to ONE app
// (its SDK keys, Test Store, offerings, entitlements and webhooks are all per
// RevenueCat project), so the connection lives on the Botflow project, not the
// user, and a RevenueCat project can be connected to only one Botflow project:
// each app pastes the secret key of its own RevenueCat project. Everything except
// that key is discovered through the RevenueCat API at connect time and cached
// here so builds and webhooks never wait on RevenueCat.
// See drizzle/0017_revenuecat_project_connections.sql.
export const projectRevenueCatConnections = pgTable('project_revenuecat_connections', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  // The project owner who connected it (audit only; access goes through the project).
  userId: text('user_id').notNull(),
  // Encrypted (src/lib/secrets.ts) RevenueCat API v2 secret key (sk_…).
  rcSecretKey: text('rc_secret_key').notNull(),
  rcProjectId: text('rc_project_id').notNull(), // proj…
  rcProjectName: text('rc_project_name'),
  // Test Store app + its PUBLIC SDK key (test_…): baked into development builds.
  rcTestStoreAppId: text('rc_test_store_app_id'),
  rcTestStoreSdkKey: text('rc_test_store_sdk_key'),
  // App Store app + its PUBLIC SDK key (appl_…): baked into release builds.
  rcAppStoreAppId: text('rc_app_store_app_id'),
  rcAppStoreSdkKey: text('rc_app_store_sdk_key'),
  // Authorization header RevenueCat sends on its webhook to us. One per
  // connection, so an inbound event resolves to exactly one Botflow project.
  inboundWebhookSecret: text('inbound_webhook_secret').notNull(),
  inboundWebhookSecretDigest: text('inbound_webhook_secret_digest').notNull(),
  // The webhook integration Botflow created in the RevenueCat project. Null
  // when automatic setup failed (the tab then shows the manual steps).
  rcWebhookIntegrationId: text('rc_webhook_integration_id'),
  webhookError: text('webhook_error'),
  // Last time RevenueCat reached our webhook for this connection (any event,
  // including RevenueCat's "send test event").
  lastEventAt: timestamp('last_event_at'),
  connectedAt: timestamp('connected_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  inboundDigestUnique: uniqueIndex('project_revenuecat_connections_inbound_digest_unique').on(t.inboundWebhookSecretDigest),
  // One RevenueCat project per Botflow project: its webhooks are project-wide,
  // so two apps on one RevenueCat project would receive each other's purchases.
  rcProjectUnique: uniqueIndex('project_revenuecat_connections_rc_project_unique').on(t.rcProjectId),
}));

export type ProjectRevenueCatConnection = typeof projectRevenueCatConnections.$inferSelect;

// LEGACY, no longer read or written: the first version stored one RevenueCat
// connection per Botflow user. No row was ever created (connecting could not
// succeed), so there is nothing to migrate. The table stays defined until a
// later migration drops it, so the deploy that removes its last readers never
// races the drop.
export const userRevenueCatIdentity = pgTable('user_revenuecat_identity', {
  userId: text('user_id').primaryKey(),
  // RevenueCat credentials.
  rcSecretKey: text('rc_secret_key'), // encrypted — server-side v2 API key (sk_...)
  rcPublicSdkKey: text('rc_public_sdk_key'), // public app-specific SDK key (appl_...)
  rcProjectId: text('rc_project_id'), // the RevenueCat project id (proj...)
  // The Authorization header value we expect inbound RevenueCat webhooks to
  // carry (the user pastes this into their RevenueCat dashboard).
  rcInboundWebhookSecret: text('rc_inbound_webhook_secret'),
  // SHA-256 of rc_inbound_webhook_secret, indexed, so the inbound webhook can
  // resolve the owning user with an O(1) lookup instead of scanning every user's
  // secret (then it still constant-time-compares the secret as defense).
  rcInboundWebhookSecretDigest: text('rc_inbound_webhook_secret_digest'),
  // Apple App Store Connect API key — LEGACY: the wizard no longer collects
  // these (2026-07-02); ASC automation will reuse the Settings credential
  // (Clerk privateMetadata via src/lib/user-credentials.ts) instead. Columns
  // kept only so previously-stored values aren't destroyed.
  ascIssuerId: text('asc_issuer_id'),
  ascKeyId: text('asc_key_id'),
  ascPrivateKeyP8: text('asc_private_key_p8'), // encrypted
  // RevenueCat Test Store (simulated purchases, no Apple setup) — discovered
  // during scaffold via listApps + listPublicApiKeys and cached here so builds
  // never block on the RevenueCat API. The key is a PUBLIC sandbox SDK key.
  // See drizzle/0006_revenuecat_test_store.sql.
  rcTestStoreAppId: text('rc_test_store_app_id'),
  rcTestStoreSdkKey: text('rc_test_store_sdk_key'),
  connectedAt: timestamp('connected_at'),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  inboundDigestIdx: index('user_revenuecat_identity_inbound_digest_idx').on(t.rcInboundWebhookSecretDigest),
}));

export type UserRevenueCatIdentity = typeof userRevenueCatIdentity.$inferSelect;
export type NewUserRevenueCatIdentity = typeof userRevenueCatIdentity.$inferInsert;

// (The old revenuecat_webhook_events dedupe table is gone — dedup lives on the
// deliveries table's (event_id, project_id) unique index below. Dropped in
// drizzle/0005_revenuecat_scaffold_state.sql.)

/** Persisted result of the last RevenueCat Convex scaffold run for a project. */
export interface RevenueCatScaffoldState {
  /** True when files, env vars, and the http.ts route all landed. */
  ok: boolean;
  filesWritten: string[];
  envSet: boolean;
  routeWired: boolean;
  envError?: string;
  filesError?: string;
  /** ISO timestamp of the attempt. */
  at: string;
}

// Durable outbox for fanning RevenueCat entitlement events out to each connected
// project's Convex site. Mirrors stripe_webhook_deliveries: the inbound receiver
// records one row per (event, project), attempts delivery inline once, and always
// 200s RevenueCat; failures are retried by /api/cron/retry-revenuecat-deliveries
// with backoff until delivered or exhausted — so a paid entitlement event is
// never silently lost.
export const revenueCatWebhookDeliveries = pgTable('revenuecat_webhook_deliveries', {
  id: uuid('id').primaryKey().defaultRandom(),
  eventId: text('event_id').notNull(),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  canonicalType: text('canonical_type').notNull(),
  payload: text('payload').notNull(),
  status: text('status').notNull().default('pending'), // 'pending' | 'delivered' | 'failed' | 'exhausted'
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at').notNull().defaultNow(),
  lastStatus: integer('last_status'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  eventProjectUnique: uniqueIndex('revenuecat_webhook_deliveries_event_project_unique').on(t.eventId, t.projectId),
  retryIdx: index('revenuecat_webhook_deliveries_retry_idx').on(t.status, t.nextAttemptAt),
}));

export type RevenueCatWebhookDelivery = typeof revenueCatWebhookDeliveries.$inferSelect;

// Platform-wide secrets that must be rotatable without a redeploy.
//
// Today this holds only the MuhKoo developer session token (key
// 'muhkoo_dev_token'), which the platform expires roughly daily and which is
// required for every MuhKoo management-plane call — provisioning apps, creating
// tables, listing schema, minting access tokens. Keeping it in an env var meant
// each refresh needed a Vercel env edit plus a redeploy; keeping it here makes
// `pnpm muhkoo:auth` a single command that refreshes local and prod at once.
//
// Values are envelope-encrypted via src/lib/secrets.ts — never plaintext.
export const platformSecrets = pgTable('platform_secrets', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
  updatedBy: text('updated_by'),
});

export type PlatformSecret = typeof platformSecrets.$inferSelect;

// Macs that serve the iOS simulator (admin panel → Simulators). Each row is
// one controller + host agent. The swift-preview, device-build and App Store
// build routes pick a host from the serving rows (src/lib/sim-hosts/routing.ts);
// with no rows at all they fall back to SIM_CONTROLLER_URL.
export const simHosts = pgTable('sim_hosts', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  controllerUrl: text('controller_url').notNull(),
  /** Browser-facing wss:// URL; null = derived from controller_url. */
  streamUrl: text('stream_url'),
  /** Host id the agent announces to its controller (matches /health). */
  agentHostId: text('agent_host_id'),
  /** encryptSecret() of this controller's platform token; null = SIM_PLATFORM_TOKEN. */
  platformTokenEnc: text('platform_token_enc'),
  /**
   * 'isolated' (build + simulator in Virtualization.framework VMs) |
   * 'build-isolated' (build in a VM, simulator on the Mac as a restricted user) |
   * 'unsecure' (both on bare metal).
   */
  runtime: text('runtime').notNull().default('build-isolated'),
  /** "26" → Xcode Simulator.app; "27"+ → Device Hub. */
  macosVersion: text('macos_version').notNull(),
  hardwareModel: text('hardware_model'),
  chip: text('chip'),
  ramGb: integer('ram_gb'),
  /** The stock two-VM Virtualization.framework cap has been removed on this Mac. */
  vmCapUnlocked: boolean('vm_cap_unlocked').notNull().default(false),
  maxSessions: integer('max_sessions').notNull().default(2),
  serving: boolean('serving').notNull().default(false),
  /** 'all' | 'beta' (only users with publicMetadata.isBeta). */
  scope: text('scope').notNull().default('all'),
  /** Lower is tried first. */
  priority: integer('priority').notNull().default(100),
  notes: text('notes'),
  /** SimHostTestResult from the last admin test run. */
  lastTest: jsonb('last_test'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export type SimHostRow = typeof simHosts.$inferSelect;

// ─── Hackathons (src/lib/hackathon/, docs/features/hackathon.md) ────────────
// An event run by the platform admin: contestants join with a code, build
// projects against a clock on a model lineup the admin controls live, submit
// one project and get judged. Nothing here touches existing tables: a project
// belongs to a hackathon through hackathon_projects.

/** Admin-set switches that don't need their own column. */
export interface HackathonSettings {
  /** Contestants may also pick their own models (plan, keys, credits) in hackathon projects. */
  allowPersonalModels?: boolean;
  /**
   * Where a hackathon project's database is created. 'hackathon': on the
   * hackathon's Convex sign-in, for everyone (contestants' own options don't
   * apply). 'byoc' (the name is historical): the contestant's usual options.
   */
  convexMode?: 'byoc' | 'hackathon';
  /** Which kinds of project contestants can start. Unset: 'both'. */
  platforms?: 'web' | 'swift' | 'both';
  /** 'optional' (unset): contestants choose; 'required': every project gets one; 'off': frontend only. */
  backend?: 'optional' | 'required' | 'off';
  /**
   * sim_hosts.id of the Macs that run this hackathon's Swift projects'
   * simulators and device builds, whatever their scope (beta only) or whether
   * they're in service for everyone. Unset or empty: the usual hosts.
   */
  simHosts?: string[];
  /** Real-money caps in USD (usage covered by a Claude/ChatGPT plan doesn't count). */
  totalBudgetUsd?: number | null;
  perUserBudgetUsd?: number | null;
  /** Judging criteria; a submission's score is the weighted sum. */
  criteria?: { id: string; label: string; max: number; weight: number }[];
  /** Contestants can no longer change which project they submit. */
  submissionsLocked?: boolean;
  /** hackathon_models.id new threads in hackathon projects start on. */
  defaultModelId?: string | null;
}

export interface HackathonAward {
  id: string;
  title: string;
  /** hackathon_participants.id of the winning submission; null until picked. */
  participantId: string | null;
  /** Shown to contestants (and replayable on the stage) once revealed. */
  revealedAt?: string | null;
}

export interface HackathonAnnouncement {
  id: string;
  text: string;
  at: string;
}

export const hackathons = pgTable('hackathons', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  tagline: text('tagline'),
  /** The brief contestants read: theme, rules, prizes. Plain text / markdown. */
  brief: text('brief'),
  /** What contestants type to get in. Unique; regenerable. */
  joinCode: text('join_code').notNull(),
  /**
   * 'draft'    being set up; invisible to contestants
   * 'open'     lobby: joinable, clock not started
   * 'live'     clock running, hackathon models usable
   * 'paused'   clock frozen (paused_remaining_ms), models refuse
   * 'ended'    time is up; contestants pick their submission
   * 'judging'  submissions locked
   * 'complete' results announced
   * A 'live' hackathon whose ends_at has passed is treated as 'ended'
   * everywhere (effectiveStatus) without anything having to flip the row.
   */
  status: text('status').notNull().default('draft'),
  /** Length of the build window; applied when the clock starts. */
  durationMinutes: integer('duration_minutes').notNull().default(180),
  startedAt: timestamp('started_at'),
  endsAt: timestamp('ends_at'),
  /** While paused: how much time was left on the clock. */
  pausedRemainingMs: bigint('paused_remaining_ms', { mode: 'number' }),
  joinsOpen: boolean('joins_open').notNull().default(true),
  maxParticipants: integer('max_participants'),
  settings: jsonb('settings').$type<HackathonSettings>().notNull().default({}),
  awards: jsonb('awards').$type<HackathonAward[]>().notNull().default([]),
  announcement: jsonb('announcement').$type<HackathonAnnouncement>(),
  /** The admin's computer, when models are routed through it (scripts/hackathon-companion.mjs). */
  relayUrl: text('relay_url'),
  /** encryptSecret() of the shared secret the companion checks. */
  relaySecretEnc: text('relay_secret_enc'),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  joinCodeUnique: uniqueIndex('hackathons_join_code_unique').on(t.joinCode),
  statusIdx: index('hackathons_status_idx').on(t.status),
}));

export type Hackathon = typeof hackathons.$inferSelect;
export type NewHackathon = typeof hackathons.$inferInsert;

export const hackathonParticipants = pgTable('hackathon_participants', {
  id: uuid('id').primaryKey().defaultRandom(),
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** Name shown on the admin's board and the stage (defaults to the account name). */
  displayName: text('display_name'),
  /** 'active' | 'removed' (removed by the admin: no models, can't rejoin). */
  status: text('status').notNull().default('active'),
  /** Real-money cap for this contestant, overriding the hackathon default. */
  budgetUsd: text('budget_usd'),
  joinedAt: timestamp('joined_at').defaultNow().notNull(),
  /** The project this contestant enters. One of their hackathon_projects. */
  submittedProjectId: uuid('submitted_project_id').references(() => projects.id, { onDelete: 'set null' }),
  submittedAt: timestamp('submitted_at'),
  /** One-line pitch shown with the submission. */
  submissionNote: text('submission_note'),
}, (t) => ({
  hackathonUserUnique: uniqueIndex('hackathon_participants_hackathon_user_unique').on(t.hackathonId, t.userId),
  userIdIdx: index('hackathon_participants_user_id_idx').on(t.userId),
}));

export type HackathonParticipant = typeof hackathonParticipants.$inferSelect;

/** Projects created by a contestant while the clock ran. */
export const hackathonProjects = pgTable('hackathon_projects', {
  projectId: uuid('project_id').primaryKey().references(() => projects.id, { onDelete: 'cascade' }),
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  /** The contestant who created it. */
  userId: text('user_id').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  hackathonUserIdx: index('hackathon_projects_hackathon_user_idx').on(t.hackathonId, t.userId),
}));

export type HackathonProject = typeof hackathonProjects.$inferSelect;

/**
 * One entry in a hackathon's model lineup. Contestants see `label` and
 * `glyph`; what serves it (`harness`, `source`, the model behind it) can be
 * swapped while the hackathon runs, and threads that picked the entry follow.
 */
export const hackathonModels = pgTable('hackathon_models', {
  id: uuid('id').primaryKey().defaultRandom(),
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  label: text('label').notNull(),
  /** An emoji / up to a few characters, or a built-in glyph name ('openai', 'anthropic', …). */
  glyph: text('glyph'),
  description: text('description'),
  /** In the contestants' picker right now. */
  enabled: boolean('enabled').notNull().default(true),
  sortOrder: integer('sort_order').notNull().default(0),
  /** Agent that runs the turn: 'opencode' | 'claude-code' | 'codex'. */
  harness: text('harness').notNull(),
  /**
   * Who answers and who pays:
   * 'platform'      Botflow's own provider key (real money, budgets apply)
   * 'claude-plan'   the hackathon's Claude sign-in (Claude Code only)
   * 'chatgpt-plan'  the hackathon's ChatGPT sign-in (Codex only)
   * 'endpoint'      a server the admin names (endpoint_base_url)
   */
  source: text('source').notNull(),
  /** Botflow model this entry is priced and capped as (a ModelId); null for a free-form model. */
  baseModelId: text('base_model_id'),
  /** Model id sent upstream. */
  apiModelId: text('api_model_id').notNull(),
  /** Reasoning effort pinned on every request; null = the provider's default. */
  effort: text('effort'),
  endpointBaseUrl: text('endpoint_base_url'),
  /** encryptSecret() of the endpoint's API key. */
  endpointApiKeyEnc: text('endpoint_api_key_enc'),
  /** Send this entry's requests through the admin's computer (hackathons.relay_url). */
  viaRelay: boolean('via_relay').notNull().default(false),
  contextTokens: integer('context_tokens'),
  supportsImages: boolean('supports_images').notNull().default(true),
  // List prices in USD per million tokens, as text (exact decimals). Null =
  // priced as base_model_id; a free-form model with no prices costs nothing.
  priceInput: text('price_input'),
  priceCachedInput: text('price_cached_input'),
  priceOutput: text('price_output'),
  /** USD caps on this entry: for everyone together, and per contestant. */
  budgetUsd: text('budget_usd'),
  perUserBudgetUsd: text('per_user_budget_usd'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  hackathonIdx: index('hackathon_models_hackathon_idx').on(t.hackathonId, t.sortOrder),
}));

export type HackathonModel = typeof hackathonModels.$inferSelect;
export type NewHackathonModel = typeof hackathonModels.$inferInsert;

/**
 * What the hackathon's models were used for, per contestant and entry. Written
 * only by the LLM proxy from metered responses. `cost_micros` is the list
 * price in millionths of a dollar; `funding` says who actually paid, so plan
 * usage can be left out of the bill.
 */
export const hackathonUsage = pgTable('hackathon_usage', {
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  userId: text('user_id').notNull(),
  /** hackathon_models.id (kept as plain text so usage outlives a deleted entry). */
  modelId: text('model_id').notNull(),
  /** Label when it was last used. */
  modelLabel: text('model_label').notNull(),
  /** 'api' (platform key or a priced endpoint: real money) | 'plan' (a Claude/ChatGPT plan). */
  funding: text('funding').notNull(),
  requests: integer('requests').notNull().default(0),
  tokensIn: bigint('tokens_in', { mode: 'number' }).notNull().default(0),
  tokensOut: bigint('tokens_out', { mode: 'number' }).notNull().default(0),
  cachedTokensRead: bigint('cached_tokens_read', { mode: 'number' }).notNull().default(0),
  cachedTokensWrite: bigint('cached_tokens_write', { mode: 'number' }).notNull().default(0),
  costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.hackathonId, t.userId, t.modelId, t.funding] }),
}));

export type HackathonUsageRow = typeof hackathonUsage.$inferSelect;

/** Spend and tokens per five minutes, for the burn chart. */
export const hackathonUsageBuckets = pgTable('hackathon_usage_buckets', {
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  /** Start of the five-minute window, epoch seconds. */
  bucket: bigint('bucket', { mode: 'number' }).notNull(),
  funding: text('funding').notNull(),
  requests: integer('requests').notNull().default(0),
  tokens: bigint('tokens', { mode: 'number' }).notNull().default(0),
  costMicros: bigint('cost_micros', { mode: 'number' }).notNull().default(0),
}, (t) => ({
  pk: primaryKey({ columns: [t.hackathonId, t.bucket, t.funding] }),
}));

/** The feed on the admin's board and the stage: joins, projects, turns, submissions. */
export const hackathonEvents = pgTable('hackathon_events', {
  id: uuid('id').primaryKey().defaultRandom(),
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  userId: text('user_id'),
  /** 'joined' | 'project_created' | 'turn_started' | 'submitted' | 'announcement' | 'status' | … */
  type: text('type').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at').defaultNow().notNull(),
}, (t) => ({
  hackathonCreatedIdx: index('hackathon_events_hackathon_created_idx').on(t.hackathonId, t.createdAt),
}));

export type HackathonEvent = typeof hackathonEvents.$inferSelect;

/** A judge's score for one submission on one criterion. */
export const hackathonScores = pgTable('hackathon_scores', {
  hackathonId: uuid('hackathon_id').notNull().references(() => hackathons.id, { onDelete: 'cascade' }),
  participantId: uuid('participant_id').notNull().references(() => hackathonParticipants.id, { onDelete: 'cascade' }),
  criterionId: text('criterion_id').notNull(),
  /** Who scored; several judges' scores are averaged. */
  judge: text('judge').notNull().default('Judge'),
  score: text('score').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
}, (t) => ({
  pk: primaryKey({ columns: [t.participantId, t.criterionId, t.judge] }),
  hackathonIdx: index('hackathon_scores_hackathon_idx').on(t.hackathonId),
}));

/**
 * Sign-ins that belong to a hackathon, not to a person: its Claude, ChatGPT
 * and Convex connections. Read and written through user-credentials.ts under
 * the id `hackathon:<uuid>`, so token refresh works exactly as it does for a
 * user. `data` is encryptSecret() of the JSON.
 */
export const serviceCredentials = pgTable('service_credentials', {
  principal: text('principal').primaryKey(),
  data: text('data').notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});
