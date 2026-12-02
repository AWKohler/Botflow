/**
 * Create a Convex project on an account reached through a Convex OAuth token
 * (a team-scoped token, `team:<slug>|<jwt>`). Used for a user's own Convex
 * account (BYOC) and for a hackathon's shared Convex sign-in.
 */
import type { UserCredentials } from '@/lib/user-credentials';

const CONVEX_CLI_API = 'https://api.convex.dev/api';

/**
 * Resolve the Convex team slug from stored credentials or the OAuth token.
 * Team-scoped tokens have format "team:<slug>|<jwt>".
 */
export function resolveConvexTeamSlug(
  creds: Pick<UserCredentials, 'convexTeamId' | 'convexOAuthAccessToken'>,
): string | null {
  if (creds.convexTeamId) return creds.convexTeamId;
  const match = creds.convexOAuthAccessToken?.match(/^team:([^|]+)\|/);
  return match ? match[1] : null;
}

/**
 * Provision a Convex project (with a production deployment and a deploy key)
 * on the team the token belongs to. Uses the Convex CLI API (/api/), which
 * accepts OAuth access tokens.
 */
export async function provisionConvexWithOAuth(
  accessToken: string,
  teamSlug: string,
  projectDisplayName: string,
): Promise<{ projectSlug: string; deploymentName: string; deploymentUrl: string; adminKey: string }> {
  const headers = {
    'Authorization': `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
  };

  const convexProjectName = `bf-${projectDisplayName.toLowerCase().replace(/[^a-z0-9]/g, '-').slice(0, 20)}`;
  const res = await fetch(`${CONVEX_CLI_API}/create_project`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ team: teamSlug, projectName: convexProjectName, deploymentType: 'prod' }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Convex create_project failed: ${res.status} ${errText}`);
  }

  const data = await res.json() as Record<string, unknown>;
  // Do NOT log the raw response — create_project can include an adminKey/deployKey.

  const projectSlug =
    (data.projectSlug as string | undefined) ||
    (data.slug as string | undefined) ||
    ((data.project as Record<string, unknown> | undefined)?.slug as string | undefined);
  const deploymentName =
    (data.deploymentName as string | undefined) ||
    (data.prodDeploymentName as string | undefined) ||
    ((data.prodDeployment as Record<string, unknown> | undefined)?.name as string | undefined) ||
    '';
  const prodUrl =
    (data.prodUrl as string | undefined) ||
    ((data.prodDeployment as Record<string, unknown> | undefined)?.url as string | undefined);

  if (!projectSlug || !deploymentName) {
    throw new Error(`Incomplete create_project response from Convex API — got keys: ${Object.keys(data).join(', ')}`);
  }

  // Convex no longer returns adminKey in create_project — fetch it separately.
  let adminKey =
    (data.adminKey as string | undefined) ||
    (data.deployKey as string | undefined) ||
    ((data.prodDeployment as Record<string, unknown> | undefined)?.adminKey as string | undefined);

  if (!adminKey) {
    const keyRes = await fetch(
      `https://api.convex.dev/v1/deployments/${deploymentName}/create_deploy_key`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: `ide-${Date.now()}` }),
      },
    );
    const keyData = await keyRes.json() as Record<string, unknown>;
    // Never log keyData — it contains the deploy key. Status only.
    console.log(`[BYOC] create_deploy_key status=${keyRes.status}`);
    if (!keyRes.ok) {
      // Platform API v1 may not accept OAuth tokens — try the CLI API fallback
      const cliKeyRes = await fetch(`https://api.convex.dev/api/get_admin_key`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ deploymentName, teamSlug }),
      });
      const cliKeyData = await cliKeyRes.json() as Record<string, unknown>;
      console.log(`[BYOC] CLI get_admin_key status=${cliKeyRes.status}`);
      adminKey =
        (cliKeyData.adminKey as string | undefined) ||
        (cliKeyData.key as string | undefined);
    } else {
      adminKey =
        (keyData.key as string | undefined) ||
        (keyData.deployKey as string | undefined) ||
        (keyData.accessToken as string | undefined);
    }
    if (!adminKey) {
      // Don't include the response body — it may contain a partial/secret key.
      throw new Error('Failed to obtain Convex deploy key from the Convex API.');
    }
  }

  return {
    projectSlug,
    deploymentName,
    deploymentUrl: prodUrl || `https://${deploymentName}.convex.cloud`,
    adminKey,
  };
}
