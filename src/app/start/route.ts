import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { getDb } from '@/db';
import { projects } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { isConvexQuotaError, provisionConvexBackend } from '@/lib/convex-platform';
import { getUserTierAndLimits, isBetaUser } from '@/lib/tier';
import { countUserConvexProjects, countUserProjects, projectWithinOwnerLimit } from '@/lib/usage';
import { creationColumns, isWorkspaceReferenceError, resolveCreationTarget, resyncWorkspaceSwitches } from '@/lib/workspaces';
import { getUserCredentials, setUserCredentials, type UserCredentials } from '@/lib/user-credentials';
import { isManagedConvexEnabled, normalizeProjectPlatform, type ProjectPlatform, type BackendType } from '@/lib/project-platform';
import { resolveModelId } from '@/lib/agent/models';
import { credFlagsFromUserCredentials } from '@/lib/agent/backend-resolution';
import { deriveAgentBackend } from '@/lib/agent/derive-backend';
import { chooseProviderForNewProject } from '@/lib/sandbox-provider';
import { canUseSwift } from '@/lib/swift-access';
import { randomUUID } from 'node:crypto';
import { provisionConvexWithOAuth, resolveConvexTeamSlug } from '@/lib/convex-user-provision';
import { tagProjectIfInHackathon } from '@/lib/hackathon/store';
import { hackathonCreation } from '@/lib/hackathon/creation';
import { createThread } from '@/lib/agent/threads';

/**
 * Provision a Convex project in the user's own account via their OAuth token.
 */
async function provisionUserConvex(
  creds: UserCredentials,
  projectDisplayName: string,
  userId: string,
): Promise<{ projectSlug: string; deploymentName: string; deploymentUrl: string; adminKey: string }> {
  const teamSlug = resolveConvexTeamSlug(creds);
  if (!teamSlug || !creds.convexOAuthAccessToken) throw new Error('Cannot determine Convex team from OAuth token');

  // Cache team slug for future requests
  if (!creds.convexTeamId) {
    await setUserCredentials(userId, { convexTeamId: teamSlug });
  }
  return provisionConvexWithOAuth(creds.convexOAuthAccessToken, teamSlug, projectDisplayName);
}

export async function GET(request: Request) {
  const { userId, redirectToSignIn } = await auth();
  const url = new URL(request.url);
  const prompt = url.searchParams.get('prompt')?.slice(0, 30000) ?? '';
  const visibility = url.searchParams.get('visibility') ?? 'public';
  const platformParam = url.searchParams.get('platform');
  // Template fork: seedSlug points at a public project whose source bundle seeds
  // the new sandbox. Forks are always the sandbox "Web" platform.
  const seedSlug = url.searchParams.get('seedSlug');
  const platform = (seedSlug ? 'sandboxed-web' : normalizeProjectPlatform(platformParam)) as ProjectPlatform;
  const backendTypeParam = url.searchParams.get('backendType');
  const modelParam = url.searchParams.get('model');
  // Legacy/renamed ids map to their successor; unknown → default model.
  const model = resolveModelId(modelParam);

  if (!userId) {
    return redirectToSignIn({ returnBackUrl: request.url });
  }

  // Started for a hackathon (its page sends ?hackathon=<id>): the project is
  // the hackathon's, its rules apply, and errors go back to its page.
  const hackathonParam = url.searchParams.get('hackathon');
  const errorRedirect = (code: string) => {
    const errUrl = new URL(hackathonParam ? '/hackathon' : '/', request.url);
    errUrl.searchParams.set('error', code);
    return NextResponse.redirect(errUrl);
  };

  // Which workspace, and so who owns the project. A member creating in a
  // shared workspace creates it for the workspace's owner, on the owner's
  // plan: every owner-scoped check below uses ownerId, not userId.
  const requestedWorkspace = url.searchParams.get('workspaceId');
  // This route creates a project on a plain GET. Creating one in a workspace
  // (possibly someone else's, on your credits) must start on Botflow itself,
  // not from a link or image on another site.
  const fetchSite = request.headers.get('sec-fetch-site');
  if (requestedWorkspace && fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return errorRedirect('workspace_cross_site');
  }
  const target = await resolveCreationTarget(userId, requestedWorkspace);
  if (!target.ok) return errorRedirect(target.code);
  const ownerId = target.ownerId;
  // Errors about the owner's plan say so (the member can't upgrade it).
  const planError = (code: string) => (target.onBehalfOfOwner ? `workspace_owner_${code}` : code);
  let ownerProjectLimit: number | null = null;
  if (target.onBehalfOfOwner) {
    try {
      const [limits, count, beta] = await Promise.all([
        getUserTierAndLimits(ownerId),
        countUserProjects(ownerId),
        isBetaUser(ownerId),
      ]);
      if (!beta && count >= limits.maxProjects) return errorRedirect('workspace_owner_limit');
      if (!beta) ownerProjectLimit = limits.maxProjects;
    } catch (err) {
      // e.g. the owner's account no longer exists.
      console.error('[start] could not check the workspace owner\'s plan:', err);
      return errorRedirect('workspace_not_found');
    }
  }

  const hackathonRules = hackathonParam
    ? await hackathonCreation({
        userId,
        hackathonId: hackathonParam,
        platform,
        backendParam: backendTypeParam,
        hackathonModel: url.searchParams.get('hackathonModel'),
        inWorkspace: Boolean(requestedWorkspace),
      })
    : null;
  if (hackathonRules && !hackathonRules.ok) return errorRedirect(hackathonRules.code);
  const hackathon = hackathonRules?.ok ? hackathonRules : null;

  // This is the landing page's primary creation path. Enforce the same Swift
  // entitlement as the JSON projects API so direct URLs cannot create an
  // unusable Swift project. (A hackathon that allows Swift provides it.)
  if (platform === 'swift' && !hackathon && !(await canUseSwift(ownerId))) {
    return errorRedirect(planError('swift_requires_pro'));
  }

  try {
    const db = getDb();
    const requestedName = url.searchParams.get('name');
    const name = requestedName?.trim()
      ? requestedName.trim().slice(0, 48)
      : prompt?.trim()
        ? prompt.slice(0, 48)
        : 'New Project';

    // Resolve backend type from server-side credential store (authoritative).
    //   'none'     -> frontend-only project, no Convex provisioning
    //   'user'     -> user-owned (BYOC), provisioned via their OAuth token
    //   'platform' -> Botflow-managed (default)
    const creds = await getUserCredentials(userId);
    let backendType: BackendType;
    // 'No Backend' is supported on platforms that have a no-backend template
    // variant: web + sandboxed-web (plain Vite) and swift (the plain swift
    // template vs. swift-convex). Mobile/multiplatform ship with Convex baked
    // in, so for those we silently coerce `none` -> `platform`.
    const supportsNoBackend =
      platform === 'web' || platform === 'sandboxed-web' || platform === 'swift';
    // Precedence: an EXPLICIT URL param always wins over the sticky saved
    // preference, then the saved preference, then platform default.
    //   • ?backendType=user  → BYOC (the hard gate below errors if no token)
    //   • ?backendType=none  → no backend (coerced to platform if unsupported)
    //   • else sticky 'none' → no backend
    //   • else sticky 'user' → BYOC, but ONLY if a Convex OAuth token actually
    //     exists (so a disconnected user — token cleared, preference left 'user'
    //     — falls back to platform instead of being stuck on convex_not_connected)
    //   • else                → platform
    // A hackathon's "every project gets a backend" turns a request for none
    // into no request; its own database or "no backends" settle it outright.
    const backendRequest =
      hackathon?.backendRequired && backendTypeParam === 'none' ? null : backendTypeParam;
    if (hackathon && hackathon.backend !== 'own') {
      backendType = hackathon.backend === 'hackathon' ? 'user' : 'none';
    } else if (backendRequest === 'muhkoo' && platform === 'sandboxed-web') {
      // MuhKoo is platform-owned and web-only; honored only for sandboxed-web.
      backendType = 'muhkoo';
    } else if (backendRequest === 'user') {
      // Your own Convex account can't back a project someone else owns.
      if (target.onBehalfOfOwner) return errorRedirect('workspace_byoc_owner_only');
      backendType = 'user';
    } else if (backendRequest === 'none') {
      backendType = supportsNoBackend ? 'none' : 'platform';
    } else if (creds.convexBackendPreference === 'none' && supportsNoBackend && !hackathon?.backendRequired) {
      backendType = 'none';
    } else if (creds.convexBackendPreference === 'user' && !!creds.convexOAuthAccessToken && !target.onBehalfOfOwner) {
      backendType = 'user';
    } else {
      backendType = 'platform';
    }
    // The database goes on the hackathon's Convex account (hackathonCreation
    // checked that one is connected).
    const hackathonConvex = hackathon?.backend === 'hackathon' ? hackathon.convex : null;
    const viaHackathonConvex = Boolean(hackathonConvex);
    console.log(
      `[start] project creation: platform=${platform} backendTypeParam=${backendTypeParam} ` +
      `pref=${creds.convexBackendPreference ?? 'null'} → backendType=${backendType}`,
    );

    // MuhKoo is in private beta — non-beta users cannot create MuhKoo projects.
    if (backendType === 'muhkoo' && !(await isBetaUser(ownerId))) {
      return errorRedirect('muhkoo_beta');
    }

    // BYOC hard gate: if user selected BYOC, they MUST have a valid OAuth token.
    // Never fall through to platform provisioning — that would consume platform resources.
    if (backendType === 'user' && !viaHackathonConvex && !creds.convexOAuthAccessToken) {
      return errorRedirect('convex_not_connected');
    }

    // Decide whether this project may provision a NEW platform-managed Convex
    // backend, and enforce the per-tier managed-Convex cap at creation time
    // (the other half of the cap; the deploy route enforces the rest):
    //   - managed Convex globally disabled (NEXT_PUBLIC_DISABLE_MANAGED_CONVEX):
    //     never, for anyone — overrides everything below
    //   - beta testers: exempt (always allowed)
    //   - free: never (unless the global override flag is set)
    //   - pro/max: allowed only while under maxConvexProjects
    // When a platform backend isn't allowed we downgrade to 'none' so the
    // workspace mounts the no-backend template — except for template forks
    // (seeded Convex code would break) and platforms without a no-backend
    // template (mobile/multiplatform ship Convex baked in), which instead bounce
    // with an upsell. We re-check server-side in case the client lied.
    if (backendType === 'platform') {
      const managedConvexEnabled = isManagedConvexEnabled();
      const cloudConvexForAll = process.env.ALLOW_CLOUD_CONVEX_FOR_ALL === 'true';
      const [limits, beta] = await Promise.all([
        getUserTierAndLimits(ownerId),
        isBetaUser(ownerId),
      ]);

      let allowed: boolean;
      if (!managedConvexEnabled) {
        allowed = false;
      } else if (beta) {
        allowed = true;
      } else if (limits.tier === 'free') {
        allowed = cloudConvexForAll;
      } else {
        const currentConvex = await countUserConvexProjects(ownerId);
        allowed = currentConvex < limits.maxConvexProjects;
      }

      if (!allowed) {
        // Did the user EXPLICITLY ask for managed Convex — either by picking it
        // this session (?backendType=platform) or via their sticky preference —
        // vs. platform merely being the resolution default? When it was explicit
        // we must surface the limit, not silently hand them a no-backend project
        // (the bug: over-cap users selected "Managed" and got no backend, no
        // error). We only fall back to 'none' when the user never asked for a
        // backend AND the platform has a no-backend template.
        // While managed Convex is globally disabled, a leftover sticky
        // 'platform' preference isn't treated as explicit — those users just
        // get a no-backend project instead of an error on every create.
        const explicitlyRequestedPlatform =
          backendRequest === 'platform' ||
          (managedConvexEnabled && creds.convexBackendPreference === 'platform');
        if (!supportsNoBackend || seedSlug || explicitlyRequestedPlatform || hackathon?.backendRequired) {
          return errorRedirect(
            !managedConvexEnabled
              ? 'managed_convex_disabled'
              : planError(limits.tier === 'free' ? 'convex_requires_pro' : 'convex_limit_reached'),
          );
        }
        backendType = 'none';
      }
    }

    // Every project in this hackathon gets a backend, and the contestant's own
    // options came to none.
    if (hackathon?.backendRequired && backendType === 'none') {
      return errorRedirect('hackathon_backend_required');
    }

    // Resolve the source bundle for a template fork (seeds the new sandbox on
    // first open). Looked up here so the column is set at insert time.
    let seedBundleUrl: string | null = null;
    if (seedSlug) {
      const [src] = await db
        .select({ publicSourceUrl: projects.publicSourceUrl })
        .from(projects)
        .where(eq(projects.publicSlug, seedSlug))
        .limit(1);
      seedBundleUrl = src?.publicSourceUrl ?? null;
    }

    // Informational only — the agent is re-derived from model + creds on
    // every turn; projects.agent_backend is no longer read.
    const initialAgentBackend = deriveAgentBackend({
      model,
      platform,
      creds: credFlagsFromUserCredentials(creds),
    }).backend;

    // Free-tier owners get the self-hosted sandbox backend (when the rollout
    // switch is on); paid tiers stay on Vercel. Sticky for the project's life.
    const sandboxProvider = await chooseProviderForNewProject(ownerId);

    const [project] = await db
      .insert(projects)
      .values({
        name,
        ...creationColumns(target, userId),
        platform,
        model,
        backendType,
        sandboxProvider,
        agentBackend: initialAgentBackend,
        currentSegmentId: randomUUID(),
        // Template fork: seed the sandbox from the source bundle on first open
        // (falls back to the template if the source had no bundle).
        ...(seedBundleUrl ? { seedBundleUrl } : {}),
        ...(seedSlug
          ? {
              sandboxTemplate:
                backendType === 'muhkoo'
                  ? ('viteMuhkoo' as const)
                  : backendType === 'none'
                    ? ('vite' as const)
                    : ('viteConvex' as const),
            }
          : {}),
      })
      .returning();

    // Parallel creates in someone else's workspace could all pass the count
    // above; the latest past the owner's limit give their slot back before
    // anything is provisioned for them.
    if (ownerProjectLimit !== null && !(await projectWithinOwnerLimit(ownerId, ownerProjectLimit))) {
      await db.delete(projects).where(eq(projects.id, project.id));
      return errorRedirect('workspace_owner_limit');
    }
    if (target.workspaceId) await resyncWorkspaceSwitches(project.id);
    if (hackathon) {
      await tagProjectIfInHackathon(project.id, userId, name, hackathon.hackathon);
      // The lineup model the contestant picked: the workspace opens on this thread.
      if (hackathon.firstThreadModel) {
        await createThread(project, userId, hackathon.firstThreadModel).catch((err) =>
          console.error('[start] could not create the first hackathon thread:', err),
        );
      }
    }

    if (backendType === 'none') {
      // No backend selected — skip provisioning entirely. The project will use
      // the no-backend template (vite_template) and never have a /convex folder.
    } else if (backendType === 'muhkoo') {
      // MuhKoo is platform-owned and provisioned lazily on first sandbox seed
      // (see the seed route). Nothing to provision here — and crucially, do NOT
      // fall through to the Convex branch below.
    } else if (backendType === 'user') {
      // BYOC: provision in the user's own Convex account via their OAuth token.
      // If this fails, delete the project and redirect with an error — never fall through.
      try {
        const convexResult =
          viaHackathonConvex && hackathonConvex
            ? await provisionConvexWithOAuth(hackathonConvex.accessToken, hackathonConvex.teamSlug, name)
            : await provisionUserConvex(creds, name, userId);

        await db.update(projects)
          .set({
            userConvexUrl: convexResult.deploymentUrl,
            userConvexDeployKey: convexResult.adminKey,
            convexProjectId: convexResult.projectSlug,
            convexDeploymentId: convexResult.deploymentName,
            convexDeployUrl: convexResult.deploymentUrl,
            backendType: 'user',
            updatedAt: new Date(),
          })
          .where(eq(projects.id, project.id));
      } catch (error) {
        // BYOC failed — clean up the project row and redirect with error
        await db.delete(projects).where(eq(projects.id, project.id));
        const msg = error instanceof Error ? error.message : String(error);
        console.error('BYOC Convex provisioning failed:', msg);
        return errorRedirect(isConvexQuotaError(msg) ? 'convex_quota' : 'convex_provision_failed');
      }
    } else {
      // Platform-managed: provision under our account
      const limits = await getUserTierAndLimits(ownerId);
      const cloudConvexForAll = process.env.ALLOW_CLOUD_CONVEX_FOR_ALL === 'true';
      if (isManagedConvexEnabled() && (cloudConvexForAll || limits.tier !== 'free')) {
        try {
          const convexProjectName = `ide-${project.id.slice(0, 8)}`;
          const convex = await provisionConvexBackend(convexProjectName);

          await db.update(projects)
            .set({
              convexProjectId: convex.projectId,
              convexDeploymentId: convex.deploymentId,
              convexDeployUrl: convex.deployUrl,
              convexDeployKey: convex.deployKey,
              updatedAt: new Date(),
            })
            .where(eq(projects.id, project.id));

          console.log(`Convex backend provisioned for project ${project.id}: ${convex.deployUrl}`);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (isConvexQuotaError(msg)) {
            console.error('Convex quota reached, cannot create project:', msg);
            return errorRedirect('convex_quota');
          }
          console.error('Failed to provision Convex backend:', error);
        }
      }
    }

    // Redirect to workspace and pass starter prompt for auto-run
    const workspaceUrl = new URL(`${url.origin}/workspace/${project.id}`);
    if (prompt) workspaceUrl.searchParams.set('prompt', prompt);
    workspaceUrl.searchParams.set('platform', platform);
    workspaceUrl.searchParams.set('model', model);
    workspaceUrl.searchParams.set('backendType', backendType);
    if (visibility) workspaceUrl.searchParams.set('visibility', visibility);
    return NextResponse.redirect(workspaceUrl);
  } catch (err) {
    // The workspace was deleted between the check and the insert (its FK).
    if (isWorkspaceReferenceError(err)) return errorRedirect('workspace_not_found');
    console.error('Failed to start project:', err);
    return NextResponse.redirect(new URL(hackathonParam ? '/hackathon' : '/', request.url));
  }
}
