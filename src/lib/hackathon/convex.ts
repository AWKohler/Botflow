/**
 * A hackathon's shared Convex sign-in.
 *
 * The admin connects one Convex account for the event. With the hackathon's
 * Convex mode set to "hackathon", a contestant's new project gets its
 * database there (stored on the project like a bring-your-own Convex
 * backend: `backendType: 'user'`, with the deployment's URL and key), so the
 * contestant never connects Convex or needs a plan that includes one.
 */
import { getUserCredentials } from "@/lib/user-credentials";
import { resolveConvexTeamSlug } from "@/lib/convex-user-provision";
import { getHackathon, hackathonIdForProject, type HackathonRuntime } from "./store";
import { hackathonPrincipal } from "./turn";

export interface HackathonConvexConnection {
  accessToken: string;
  teamSlug: string;
}

/** The Convex account new projects are created on, when the hackathon provides one. */
export async function hackathonConvexConnection(
  hackathon: Pick<HackathonRuntime, "id" | "settings">,
): Promise<HackathonConvexConnection | null> {
  if (hackathon.settings.convexMode !== "hackathon") return null;
  const creds = await getUserCredentials(hackathonPrincipal(hackathon.id));
  if (!creds.convexOAuthAccessToken) return null;
  const teamSlug = resolveConvexTeamSlug(creds);
  return teamSlug ? { accessToken: creds.convexOAuthAccessToken, teamSlug } : null;
}

/**
 * The Convex OAuth token behind a bring-your-own-Convex project: the user's
 * own, or, for a project created in a hackathon, the hackathon's.
 */
export async function convexOAuthTokenForProject(projectId: string, userId: string): Promise<string | null> {
  const hackathonId = await hackathonIdForProject(projectId).catch(() => null);
  const hackathonToken = async () =>
    hackathonId ? (await getUserCredentials(hackathonPrincipal(hackathonId))).convexOAuthAccessToken : null;
  // In a hackathon whose databases live on its own account, that account
  // holds this project's deployment even when the contestant has a Convex
  // connection of their own.
  if (hackathonId) {
    const hackathon = await getHackathon(hackathonId).catch(() => null);
    if (hackathon?.settings.convexMode === "hackathon") {
      const token = await hackathonToken();
      if (token) return token;
    }
  }
  return (await getUserCredentials(userId)).convexOAuthAccessToken ?? (await hackathonToken());
}
