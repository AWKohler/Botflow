/**
 * Which model a turn in a hackathon project runs, decided on the server.
 *
 * A project created by a contestant while the clock ran belongs to that
 * hackathon. While the hackathon is live, a turn there runs on an entry of
 * the hackathon's lineup: paid for by the hackathon, on the agent the entry
 * names, with none of the user's own credentials, tier or credits involved.
 * Before the start, after the end, for someone who isn't a contestant, or
 * when the thread holds one of the contestant's own models and the hackathon
 * allows that, the turn is an ordinary one (`kind: "none"`).
 */
import { MODEL_CONFIGS } from "@/lib/agent/models";
import { LLM_PROXY_PROVIDERS, type LlmProxyProvider } from "@/lib/agent/llm-proxy/providers";
import { llmProxyOrigin } from "@/lib/agent/llm-proxy/token";
import { getUserCredentials } from "@/lib/user-credentials";
import {
  effectiveStatus,
  selectHackathonModel,
  type HackathonModelPublic,
} from "./shared";
import {
  getHackathon,
  getModels,
  getParticipant,
  hackathonIdForProject,
  type HackathonRuntime,
  type ModelRuntime,
  type ParticipantRuntime,
} from "./store";
import { BUDGET_MESSAGE, budgetLimits, exhaustedBudget, exhaustedEntries } from "./spend";

/** The id a hackathon's own Claude / ChatGPT / Convex sign-ins are stored under. */
export function hackathonPrincipal(hackathonId: string): string {
  return `hackathon:${hackathonId}`;
}

export interface HackathonTurn {
  hackathon: HackathonRuntime;
  participant: ParticipantRuntime;
  entry: ModelRuntime;
}

export type HackathonRefusalReason =
  | "hackathon_paused"
  | "hackathon_no_models"
  | "hackathon_budget"
  | "hackathon_model_unavailable";

export type HackathonTurnResolution =
  | { kind: "none" }
  | { kind: "refuse"; reason: HackathonRefusalReason; message: string }
  | { kind: "hackathon"; turn: HackathonTurn };

/** Which /api/internal/llm-proxy/<provider> serves an entry; null when it can't be served. */
export function proxyProviderForEntry(entry: Pick<ModelRuntime, "source" | "baseModelId">): LlmProxyProvider | null {
  if (entry.source === "claude-plan") return "anthropic";
  if (entry.source === "chatgpt-plan") return "codex";
  if (entry.source === "endpoint") return "custom";
  if (!entry.baseModelId) return null;
  return MODEL_CONFIGS[entry.baseModelId].provider;
}

/**
 * The base URL the in-sandbox agent is pointed at. Each agent appends its own
 * path (Claude Code `/v1/messages`, Codex `/responses`, OpenCode
 * `/chat/completions` or the provider's usual one).
 */
export function sandboxProxyBase(origin: string, entry: Pick<ModelRuntime, "source" | "baseModelId" | "harness">): string | null {
  const provider = proxyProviderForEntry(entry);
  if (!provider) return null;
  const base = `${llmProxyOrigin(origin)}/api/internal/llm-proxy/${provider}`;
  if (entry.harness === "claude-code") return base;
  if (entry.harness === "codex") return provider === "openai" ? `${base}/v1` : base;
  return `${base}${LLM_PROXY_PROVIDERS[provider].sandboxBasePath}`;
}

/**
 * Why an entry can't serve a request right now, in the admin's terms, or null
 * when it can. Also shown on the lineup so a missing sign-in is obvious
 * before a contestant hits it.
 */
export async function entryProblem(hackathon: HackathonRuntime, entry: ModelRuntime): Promise<string | null> {
  if (entry.viaRelay && !(hackathon.relayUrl && hackathon.relaySecretEnc)) {
    return "Set up the relay to your computer, or stop routing this model through it.";
  }
  if (entry.source === "platform") {
    const provider = proxyProviderForEntry(entry);
    const env = provider ? LLM_PROXY_PROVIDERS[provider].platformKeyEnv : null;
    if (!env || !process.env[env]) return `Botflow has no API key for this provider${env ? ` (${env})` : ""}.`;
    return null;
  }
  if (entry.source === "endpoint") {
    return entry.endpointBaseUrl ? null : "This model has no endpoint URL.";
  }
  const creds = await getUserCredentials(hackathonPrincipal(hackathon.id));
  if (entry.source === "claude-plan") return creds.claudeOAuthAccessToken ? null : "Connect the hackathon's Claude plan.";
  return creds.codexOAuthAccessToken ? null : "Connect the hackathon's ChatGPT plan.";
}

function toPublic(entry: ModelRuntime, exhausted: boolean): HackathonModelPublic {
  return {
    id: entry.id,
    label: entry.label,
    glyph: entry.glyph,
    description: entry.description,
    harness: entry.harness,
    supportsImages: entry.supportsImages,
    contextTokens: entry.contextTokens,
    exhausted,
  };
}

/** The lineup as one contestant sees it: entries switched on, in order, with used-up budgets marked. */
export async function publicLineup(
  hackathon: HackathonRuntime,
  participant: ParticipantRuntime | null,
): Promise<HackathonModelPublic[]> {
  const entries = (await getModels(hackathon.id)).filter((m) => m.enabled);
  const exhausted = participant
    ? await exhaustedEntries(hackathon, participant, entries).catch(() => new Set<string>())
    : new Set<string>();
  return entries.map((entry) => toPublic(entry, exhausted.has(entry.id)));
}

/**
 * Decide how a turn runs. `storedModel` is the thread's raw `model` column.
 */
export async function resolveHackathonTurn(input: {
  userId: string;
  projectId: string;
  storedModel: string | null | undefined;
  now?: number;
}): Promise<HackathonTurnResolution> {
  const hackathonId = await hackathonIdForProject(input.projectId);
  if (!hackathonId) return { kind: "none" };
  const hackathon = await getHackathon(hackathonId);
  if (!hackathon) return { kind: "none" };
  const status = effectiveStatus(hackathon, input.now);
  if (status !== "live" && status !== "paused") return { kind: "none" };
  const participant = await getParticipant(hackathonId, input.userId);
  if (!participant || participant.status !== "active") return { kind: "none" };

  const entries = (await getModels(hackathonId)).filter((m) => m.enabled);
  const selection = selectHackathonModel({
    stored: input.storedModel,
    models: entries.map((e) => toPublic(e, false)),
    defaultModelId: hackathon.settings.defaultModelId,
    allowPersonalModels: Boolean(hackathon.settings.allowPersonalModels),
  });
  if (selection.kind === "personal") return { kind: "none" };
  if (selection.kind === "none") {
    return {
      kind: "refuse",
      reason: "hackathon_no_models",
      message: "The organizer hasn't switched on any models for this hackathon yet. Try again in a moment.",
    };
  }
  if (status === "paused") {
    return {
      kind: "refuse",
      reason: "hackathon_paused",
      message: "The hackathon is paused. Your work is safe; the agent will be back when the clock restarts.",
    };
  }
  const entry = entries.find((e) => e.id === selection.model.id)!;
  if (await entryProblem(hackathon, entry)) {
    return {
      kind: "refuse",
      reason: "hackathon_model_unavailable",
      message: `${entry.label} isn't available right now. Pick another model, or tell the organizer.`,
    };
  }
  const scope = await exhaustedBudget(hackathonId, input.userId, entry, budgetLimits(hackathon, entry, participant));
  if (scope) {
    return { kind: "refuse", reason: "hackathon_budget", message: BUDGET_MESSAGE[scope](entry.label) };
  }
  return { kind: "hackathon", turn: { hackathon, participant, entry } };
}

/** The 422 the agent routes answer with (same shape as agentUnavailableResponse). */
export function hackathonRefusalResponse(reason: HackathonRefusalReason, message: string): Response {
  return new Response(JSON.stringify({ error: message, reason }), {
    status: 422,
    headers: { "Content-Type": "application/json" },
  });
}
