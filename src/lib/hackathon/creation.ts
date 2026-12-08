/**
 * Starting a project for a hackathon.
 *
 * A project belongs to a hackathon only when it is started for it: the
 * hackathon page sends `/start?hackathon=<id>`. Projects started anywhere
 * else (the landing page, the projects API, the iOS app) are the person's
 * own, even during the event. The hackathon's rules on what may be started
 * (platforms, backends, where databases live) apply to hackathon projects
 * only, and are decided here, on the server.
 */
import { effectiveStatus, hackathonAllowsPlatform, hackathonBackendOf, hackathonModelRef, hackathonPlatformsOf, isUuid } from "./shared";
import { getHackathon, getModel, RESULTS_VISIBLE_MS, liveHackathonFor, hackathonIdForProject, type HackathonRuntime } from "./store";
import { hackathonConvexConnection, type HackathonConvexConnection } from "./convex";

/** Error codes, shown by the hackathon page (`/hackathon?error=<code>`). */
export type HackathonCreationError =
  /** Not a contestant in this hackathon, or its clock isn't running. */
  | "hackathon_not_live"
  | "hackathon_platform"
  /** Databases are on the hackathon's Convex account, and none is connected. */
  | "hackathon_database_unavailable"
  /** Every project needs a backend, and the contestant's own options gave none. */
  | "hackathon_backend_required"
  | "hackathon_workspace";

export type HackathonCreation =
  | {
      ok: true;
      hackathon: HackathonRuntime;
      /**
       * 'hackathon': the database goes on the hackathon's Convex account;
       * 'none': no backend; 'own': the contestant's usual options decide
       * (check the result with `backendRequired`).
       */
      backend: "hackathon" | "none" | "own";
      convex: HackathonConvexConnection | null;
      backendRequired: boolean;
      /** What the project's first thread runs, when the contestant picked a lineup model. */
      firstThreadModel: string | null;
    }
  | { ok: false; code: HackathonCreationError };

export async function hackathonCreation(input: {
  userId: string;
  hackathonId: string;
  platform: string;
  /** The `backendType` the page asked for ('hackathon', 'none', or one of the usual ones). */
  backendParam: string | null;
  /** A lineup entry id the first thread should start on. */
  hackathonModel: string | null;
  inWorkspace: boolean;
  now?: number;
}): Promise<HackathonCreation> {
  // Hackathon projects belong to the contestant: never someone else's workspace.
  if (input.inWorkspace) return { ok: false, code: "hackathon_workspace" };
  const now = input.now ?? Date.now();
  const hackathon = await liveHackathonFor(input.userId, now);
  // A paused clock counts for the models, not for starting new projects.
  if (!hackathon || hackathon.id !== input.hackathonId || effectiveStatus(hackathon, now) !== "live") {
    return { ok: false, code: "hackathon_not_live" };
  }
  const settings = hackathon.settings;
  if (!hackathonAllowsPlatform(hackathonPlatformsOf(settings), input.platform)) {
    return { ok: false, code: "hackathon_platform" };
  }

  const policy = hackathonBackendOf(settings);
  let backend: "hackathon" | "none" | "own";
  let convex: HackathonConvexConnection | null = null;
  if (policy === "off") {
    backend = "none";
  } else if (input.backendParam === "none" && policy === "optional") {
    backend = "none";
  } else if (settings.convexMode === "hackathon") {
    convex = await hackathonConvexConnection(hackathon).catch(() => null);
    if (!convex) return { ok: false, code: "hackathon_database_unavailable" };
    backend = "hackathon";
  } else {
    backend = "own";
  }

  let firstThreadModel: string | null = null;
  if (isUuid(input.hackathonModel)) {
    const entry = await getModel(hackathon.id, input.hackathonModel.toLowerCase()).catch(() => null);
    if (entry?.enabled) firstThreadModel = hackathonModelRef(entry.id);
  }

  return { ok: true, hackathon, backend, convex, backendRequired: policy === "required", firstThreadModel };
}

/**
 * The hackathon a project was started for, while it still shapes the
 * project: from the start until a week after the results (as long as the
 * contestants' Hackathon tab shows it).
 */
async function hackathonInForce(projectId: string, now: number): Promise<HackathonRuntime | null> {
  const hackathonId = await hackathonIdForProject(projectId);
  if (!hackathonId) return null;
  const hackathon = await getHackathon(hackathonId);
  if (!hackathon) return null;
  const status = effectiveStatus(hackathon, now);
  if (status === "draft") return null;
  if (status === "complete" && now - (hackathon.endsAt ?? hackathon.createdAt) > RESULTS_VISIBLE_MS) return null;
  return hackathon;
}

/**
 * Whether a hackathon lets this project use Swift although its owner's plan
 * doesn't include it: a Swift project started for a hackathon (which could
 * only happen while it allowed Swift), while the hackathon is in force.
 * Changing the hackathon's platforms later doesn't take Swift away from
 * projects already started.
 */
export async function hackathonGrantsSwift(projectId: string, now = Date.now()): Promise<boolean> {
  return (await hackathonInForce(projectId, now)) !== null;
}

/**
 * The simulator hosts the admin picked for this project's hackathon
 * (sim_hosts ids), or null when the usual hosts apply: not a hackathon
 * project, the hackathon no longer in force, or none picked.
 */
export async function hackathonSimHostIds(projectId: string, now = Date.now()): Promise<string[] | null> {
  const hackathon = await hackathonInForce(projectId, now);
  const ids = hackathon?.settings.simHosts;
  return ids && ids.length > 0 ? ids : null;
}
