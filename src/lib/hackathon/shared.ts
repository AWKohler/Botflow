/**
 * Hackathon vocabulary and the pure rules both sides must agree on: the
 * clock, which model a thread runs, and what a lineup entry may be made of.
 *
 * Client-safe: no server imports. The browser uses these to draw the
 * countdown and pick the agent endpoint; the server re-runs the same rules
 * (src/lib/hackathon/turn.ts) and is the one that decides.
 */
import { MODEL_CONFIGS, type EffortLevel, type ModelId, type Provider } from "@/lib/agent/models";
import type { AgentBackend } from "@/lib/agent/backend-resolution";

/* ------------------------------- new projects ------------------------------ */

export type HackathonPlatforms = "web" | "swift" | "both";
export type HackathonBackendPolicy = "optional" | "required" | "off";

export const PLATFORMS_LABEL: Record<HackathonPlatforms, string> = { both: "Web and Swift", web: "Web only", swift: "Swift only" };
export const BACKEND_POLICY_LABEL: Record<HackathonBackendPolicy, string> = {
  optional: "Contestants choose",
  required: "Every project",
  off: "No backends",
};

interface ProjectRuleSettings {
  platforms?: HackathonPlatforms;
  backend?: HackathonBackendPolicy;
  convexMode?: "byoc" | "hackathon";
}

export function hackathonPlatformsOf(settings: ProjectRuleSettings): HackathonPlatforms {
  return settings.platforms === "web" || settings.platforms === "swift" ? settings.platforms : "both";
}

export function hackathonBackendOf(settings: ProjectRuleSettings): HackathonBackendPolicy {
  return settings.backend === "required" || settings.backend === "off" ? settings.backend : "optional";
}

/** Whether a hackathon lets contestants start a project on this platform ('sandboxed-web' and 'web' are Web). */
export function hackathonAllowsPlatform(platforms: HackathonPlatforms, platform: string): boolean {
  const kind = platform === "swift" ? "swift" : platform === "sandboxed-web" || platform === "web" ? "web" : null;
  if (!kind) return false;
  return platforms === "both" || platforms === kind;
}

/* --------------------------------- status --------------------------------- */

export const HACKATHON_STATUSES = ["draft", "open", "live", "paused", "ended", "judging", "complete"] as const;
export type HackathonStatus = (typeof HACKATHON_STATUSES)[number];

/** Contestants can see the hackathon (and its tab) in these. */
export const VISIBLE_STATUSES: readonly HackathonStatus[] = ["open", "live", "paused", "ended", "judging", "complete"];
/** The tab shows for everyone (not only contestants) while one is in these. */
export const RUNNING_STATUSES: readonly HackathonStatus[] = ["open", "live", "paused", "ended", "judging"];

export const STATUS_LABEL: Record<HackathonStatus, string> = {
  draft: "Draft",
  open: "Lobby open",
  live: "Live",
  paused: "Paused",
  ended: "Time's up",
  judging: "Judging",
  complete: "Results in",
};

type Instant = Date | string | number | null | undefined;

function toMs(value: Instant): number | null {
  if (value == null) return null;
  if (typeof value === "number") return value;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export interface ClockSource {
  status: string;
  durationMinutes: number;
  startedAt: Instant;
  endsAt: Instant;
  pausedRemainingMs: number | null | undefined;
}

/**
 * The status in force right now. Nothing flips a live hackathon to 'ended'
 * when its time runs out; everything that reads the status goes through here.
 */
export function effectiveStatus(h: Pick<ClockSource, "status" | "endsAt">, now = Date.now()): HackathonStatus {
  const status = (HACKATHON_STATUSES as readonly string[]).includes(h.status) ? (h.status as HackathonStatus) : "draft";
  if (status === "live") {
    const end = toMs(h.endsAt);
    if (end != null && end <= now) return "ended";
  }
  return status;
}

export interface HackathonClock {
  status: HackathonStatus;
  /** Length of the build window, pauses excluded. */
  totalMs: number;
  /** Time left to build: the whole window before the start, frozen while paused, 0 once over. */
  remainingMs: number;
  /** 0 → 1 across the build window. */
  progress: number;
  /** The clock is counting down right now. */
  running: boolean;
  /** Epoch ms the clock reaches zero; only while running. */
  endsAt: number | null;
}

export function hackathonClock(h: ClockSource, now = Date.now()): HackathonClock {
  const status = effectiveStatus(h, now);
  const totalMs = Math.max(0, h.durationMinutes) * 60_000;
  let remainingMs: number;
  if (status === "draft" || status === "open") remainingMs = totalMs;
  else if (status === "live") remainingMs = Math.max(0, (toMs(h.endsAt) ?? now) - now);
  else if (status === "paused") remainingMs = Math.max(0, h.pausedRemainingMs ?? 0);
  else remainingMs = 0;
  const progress = totalMs > 0 ? Math.min(1, Math.max(0, 1 - remainingMs / totalMs)) : status === "live" ? 0 : 1;
  return {
    status,
    totalMs,
    remainingMs,
    progress,
    running: status === "live",
    endsAt: status === "live" ? toMs(h.endsAt) : null,
  };
}

/** "2:05:09", "05:09", or "0:00" — for the countdown. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/* -------------------------------- join codes ------------------------------- */

/** No 0/O, 1/I/L: the code is read off a projector and typed on phones. */
export const JOIN_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const JOIN_CODE_LENGTH = 6;

/** What is stored and compared: uppercase letters and digits only. */
export function normalizeJoinCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** "K7M2QX" → "K7M-2QX". */
export function formatJoinCode(code: string): string {
  const clean = normalizeJoinCode(code);
  return clean.length === JOIN_CODE_LENGTH ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean;
}

/* ------------------------------- model lineup ------------------------------ */

export const HACKATHON_HARNESSES = ["opencode", "claude-code", "codex"] as const satisfies readonly AgentBackend[];
export const HACKATHON_SOURCES = ["platform", "claude-plan", "chatgpt-plan", "endpoint"] as const;
export type HackathonSource = (typeof HACKATHON_SOURCES)[number];
export type HackathonFunding = "api" | "plan";

export const SOURCE_LABEL: Record<HackathonSource, string> = {
  platform: "Botflow API key",
  "claude-plan": "Claude plan",
  "chatgpt-plan": "ChatGPT plan",
  endpoint: "Custom endpoint",
};

/** What each agent expects the server behind it to speak. */
export const HARNESS_PROTOCOL: Record<AgentBackend, string> = {
  opencode: "OpenAI Chat Completions",
  "claude-code": "Anthropic Messages",
  codex: "OpenAI Responses",
};

export function fundingForSource(source: HackathonSource): HackathonFunding {
  return source === "claude-plan" || source === "chatgpt-plan" ? "plan" : "api";
}

function providerOf(baseModelId: string | null | undefined): Provider | null {
  if (!baseModelId || !(baseModelId in MODEL_CONFIGS)) return null;
  return MODEL_CONFIGS[baseModelId as ModelId].provider;
}

/**
 * The agents that can run an entry. A plan only works through its vendor's
 * own agent; a Botflow key works through OpenCode, plus the vendor's agent
 * for Anthropic and OpenAI models; a custom endpoint is whatever the admin
 * says it speaks.
 */
export function harnessesFor(source: HackathonSource, baseModelId: string | null | undefined): AgentBackend[] {
  if (source === "claude-plan") return ["claude-code"];
  if (source === "chatgpt-plan") return ["codex"];
  if (source === "endpoint") return ["opencode", "codex", "claude-code"];
  const provider = providerOf(baseModelId);
  if (provider === "anthropic") return ["opencode", "claude-code"];
  if (provider === "openai") return ["opencode", "codex"];
  return ["opencode"];
}

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/** Everything the admin sets on a lineup entry. */
export interface HackathonModelInput {
  label: string;
  glyph: string | null;
  description: string | null;
  enabled: boolean;
  harness: AgentBackend;
  source: HackathonSource;
  baseModelId: string | null;
  apiModelId: string;
  effort: EffortLevel | null;
  endpointBaseUrl: string | null;
  /** undefined = keep the stored key; null/"" = remove it. */
  endpointApiKey?: string | null;
  viaRelay: boolean;
  contextTokens: number | null;
  supportsImages: boolean;
  priceInput: number | null;
  priceCachedInput: number | null;
  priceOutput: number | null;
  budgetUsd: number | null;
  perUserBudgetUsd: number | null;
}

const GLYPH_MAX_DATA_URL = 96_000;

/** Built-in marks, written `icon:<name>`. */
export const GLYPH_ICONS = ["openai", "anthropic", "google", "xai", "fireworks", "opencode", "bolt", "sparkles", "rocket", "flame", "trophy", "gift", "cpu", "brain", "star", "zap"] as const;

export function isImageGlyph(glyph: string | null | undefined): boolean {
  return Boolean(glyph && (glyph.startsWith("https://") || glyph.startsWith("data:image/")));
}

/** Field → problem, empty when the entry is valid. */
export function validateHackathonModelInput(input: HackathonModelInput): Record<string, string> {
  const errors: Record<string, string> = {};
  const label = input.label.trim();
  if (!label) errors.label = "Give the model a name.";
  else if (label.length > 60) errors.label = "Keep the name under 60 characters.";

  if (input.glyph) {
    const g = input.glyph;
    if (g.startsWith("data:image/")) {
      if (g.length > GLYPH_MAX_DATA_URL) errors.glyph = "That image is too large. Use one under 64 KB.";
    } else if (g.startsWith("https://")) {
      if (g.length > 500) errors.glyph = "That image address is too long.";
    } else if (g.startsWith("icon:")) {
      if (!(GLYPH_ICONS as readonly string[]).includes(g.slice(5))) errors.glyph = "Unknown icon.";
    } else if ([...g].length > 4) {
      errors.glyph = "Use an emoji, up to four characters, an icon or an image.";
    }
  }
  if (input.description && input.description.length > 200) errors.description = "Keep the description under 200 characters.";

  if (!(HACKATHON_SOURCES as readonly string[]).includes(input.source)) errors.source = "Pick where this model is served from.";
  if (!(HACKATHON_HARNESSES as readonly string[]).includes(input.harness)) errors.harness = "Pick an agent.";
  else if (!errors.source && !harnessesFor(input.source, input.baseModelId).includes(input.harness)) {
    errors.harness = "That agent can't run a model from this source.";
  }

  if (input.source === "platform") {
    if (!input.baseModelId || !(input.baseModelId in MODEL_CONFIGS)) errors.baseModelId = "Pick a Botflow model.";
  } else if (input.baseModelId && !(input.baseModelId in MODEL_CONFIGS)) {
    errors.baseModelId = "Unknown Botflow model.";
  }

  const apiModelId = input.apiModelId.trim();
  if (!apiModelId) errors.apiModelId = "Enter the model id to request.";
  else if (apiModelId.length > 200 || /\s/.test(apiModelId)) errors.apiModelId = "A model id has no spaces and at most 200 characters.";

  if (input.effort && !EFFORT_LEVELS.includes(input.effort)) errors.effort = "Unknown effort level.";

  if (input.source === "endpoint") {
    const url = (input.endpointBaseUrl ?? "").trim();
    let parsed: URL | null = null;
    try {
      parsed = new URL(url);
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
      errors.endpointBaseUrl = "Enter the server's base URL, starting with https:// or http://.";
    } else if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      errors.endpointBaseUrl = "Use a plain base URL: no sign-in, query or fragment.";
    }
  }

  if (input.contextTokens != null && (!Number.isInteger(input.contextTokens) || input.contextTokens < 1_000 || input.contextTokens > 10_000_000)) {
    errors.contextTokens = "Context size is a whole number of tokens between 1,000 and 10,000,000.";
  }
  for (const key of ["priceInput", "priceCachedInput", "priceOutput"] as const) {
    const v = input[key];
    if (v != null && (!Number.isFinite(v) || v < 0 || v > 10_000)) errors[key] = "Enter a price in dollars per million tokens.";
  }
  for (const key of ["budgetUsd", "perUserBudgetUsd"] as const) {
    const v = input[key];
    if (v != null && (!Number.isFinite(v) || v < 0 || v > 1_000_000)) errors[key] = "Enter a dollar amount.";
  }
  return errors;
}

/* --------------------------- what a thread runs ---------------------------- */

/** chat_sessions.model holds one of these for a thread on a hackathon model. */
export const HK_PREFIX = "hk:";
export const HK_DEFAULT_REF = "hk:default";

export type HackathonModelRef = { kind: "default" } | { kind: "entry"; id: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

export function parseHackathonModelRef(stored: string | null | undefined): HackathonModelRef | null {
  if (!stored || !stored.startsWith(HK_PREFIX)) return null;
  const rest = stored.slice(HK_PREFIX.length);
  if (rest === "default") return { kind: "default" };
  return isUuid(rest) ? { kind: "entry", id: rest.toLowerCase() } : null;
}

export function hackathonModelRef(id: string | "default"): string {
  return `${HK_PREFIX}${id}`;
}

/** A lineup entry as contestants see it. Nothing here says who serves it. */
export interface HackathonModelPublic {
  id: string;
  label: string;
  glyph: string | null;
  description: string | null;
  harness: AgentBackend;
  supportsImages: boolean;
  contextTokens: number;
  /** A budget for this entry is used up: shown, not usable. */
  exhausted: boolean;
}

export type HackathonSelection =
  | { kind: "hackathon"; model: HackathonModelPublic; /** the thread's own pick is gone; this is the default */ fellBack: boolean }
  /** The thread runs one of the contestant's own models. */
  | { kind: "personal" }
  /** Nothing in the lineup is on, and contestants' own models aren't allowed. */
  | { kind: "none" };

/**
 * The model a thread in a hackathon project runs, from what the thread has
 * stored and the lineup as it is now:
 *   - its own entry while that entry is switched on;
 *   - otherwise the default entry (the admin's pick, else the first one on),
 *     so turning a model off moves its threads instead of stranding them;
 *   - a thread holding one of the contestant's own models keeps it only when
 *     the hackathon allows that.
 * `models` is the entries that are switched on, in lineup order.
 */
export function selectHackathonModel(input: {
  stored: string | null | undefined;
  models: HackathonModelPublic[];
  defaultModelId: string | null | undefined;
  allowPersonalModels: boolean;
}): HackathonSelection {
  const { models, allowPersonalModels } = input;
  const ref = parseHackathonModelRef(input.stored);
  if (!ref && allowPersonalModels) return { kind: "personal" };

  if (ref?.kind === "entry") {
    const own = models.find((m) => m.id === ref.id);
    if (own) return { kind: "hackathon", model: own, fellBack: false };
  }
  const usable = models.filter((m) => !m.exhausted);
  const pool = usable.length ? usable : models;
  const fallback = pool.find((m) => m.id === input.defaultModelId) ?? pool[0];
  if (fallback) return { kind: "hackathon", model: fallback, fellBack: ref?.kind === "entry" };
  return allowPersonalModels ? { kind: "personal" } : { kind: "none" };
}

/* ----------------------------- what clients get ---------------------------- */

export interface HackathonPublic {
  id: string;
  name: string;
  tagline: string | null;
  brief: string | null;
  status: HackathonStatus;
  durationMinutes: number;
  /** Epoch ms; with serverNow, lets a client with a wrong clock count down right. */
  startedAt: number | null;
  endsAt: number | null;
  pausedRemainingMs: number | null;
  allowPersonalModels: boolean;
  submissionsLocked: boolean;
  /** Contestants' new projects get a database without connecting Convex themselves. */
  providesConvex: boolean;
  /** Which kinds of project contestants can start. */
  platforms: HackathonPlatforms;
  /** Whether hackathon projects get a backend: contestants choose, always, or never. */
  backend: HackathonBackendPolicy;
  /** Where that backend is created: on the hackathon's Convex account, or the contestant's usual options. */
  databaseSource: "hackathon" | "own";
  announcement: { id: string; text: string; at: string } | null;
  participantCount: number;
}

export interface HackathonProjectPublic {
  id: string;
  name: string;
  thumbnailUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HackathonResultPublic {
  awardId: string;
  title: string;
  /** Null until the admin reveals it. */
  winner: { participantId: string; displayName: string; projectName: string | null; isMe: boolean } | null;
}

/** GET /api/hackathon. */
export interface HackathonStateResponse {
  /** A hackathon is running: show the tab. */
  active: boolean;
  serverNow: number;
  /** The hackathon this user is in, if any. */
  hackathon: HackathonPublic | null;
  me: {
    participantId: string;
    displayName: string | null;
    status: "active" | "removed";
    submittedProjectId: string | null;
    submittedAt: string | null;
    submissionNote: string | null;
  } | null;
  /** The lineup: entries that are switched on, in order. */
  models: HackathonModelPublic[];
  defaultModelId: string | null;
  /** The user's hackathon projects, newest first. */
  projects: HackathonProjectPublic[];
  /** Awards, once the hackathon is complete. */
  results: HackathonResultPublic[];
  /** The project asked about (`?projectId=`) is one of this hackathon's. */
  projectInHackathon: boolean;
}

export const EMPTY_HACKATHON_STATE: HackathonStateResponse = {
  active: false,
  serverNow: 0,
  hackathon: null,
  me: null,
  models: [],
  defaultModelId: null,
  projects: [],
  results: [],
  projectInHackathon: false,
};
