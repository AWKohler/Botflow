/**
 * What a thread in a hackathon project stores as its model.
 *
 * `chat_sessions.model` holds either a Botflow model id or a hackathon
 * reference: `hk:default` (whatever the hackathon's default entry is at the
 * time) or `hk:<entry id>`. Everything that only understands Botflow models
 * reads it through `threadModel()`, which maps a reference to the default
 * Botflow model, so older clients and the iOS app keep working; the hackathon
 * reference travels next to it as `hackathonModel`.
 */
import { effectiveStatus, hackathonModelRef, isUuid, parseHackathonModelRef } from "./shared";
import { getHackathon, getModel, hackathonIdForProject } from "./store";

/** The `hackathonModel` field of thread responses: "default", an entry id, or null. */
export function hackathonModelOf(stored: string | null | undefined): string | null {
  const ref = parseHackathonModelRef(stored);
  if (!ref) return null;
  return ref.kind === "default" ? "default" : ref.id;
}

/**
 * Turn a client's `hackathonModel` ("default" or an entry id) into the value
 * to store, or null when this project has no such entry. An entry that is
 * switched off is still accepted: the thread then runs the default.
 */
export async function hackathonRefForThread(projectId: string, value: unknown): Promise<string | null> {
  if (value !== "default" && !isUuid(value)) return null;
  const hackathonId = await hackathonIdForProject(projectId);
  if (!hackathonId) return null;
  if (value === "default") return hackathonModelRef("default");
  return (await getModel(hackathonId, value.toLowerCase())) ? hackathonModelRef(value.toLowerCase()) : null;
}

/** What a new thread starts on when nothing was picked: the hackathon's default while it is on. */
export async function defaultThreadModelRef(projectId: string): Promise<string | null> {
  try {
    const hackathonId = await hackathonIdForProject(projectId);
    if (!hackathonId) return null;
    const hackathon = await getHackathon(hackathonId);
    if (!hackathon) return null;
    const status = effectiveStatus(hackathon);
    return status === "live" || status === "paused" ? hackathonModelRef("default") : null;
  } catch {
    return null;
  }
}
