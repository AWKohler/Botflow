/**
 * Shapes of the hackathon admin API (/api/hackathon-admin/**), shared by the
 * routes and the admin pages. Types only: safe to import in the browser.
 */
import type { HackathonAnnouncement, HackathonAward, HackathonSettings } from "@/db/schema";
import type { EffortLevel, Provider } from "@/lib/agent/models";
import type { AgentBackend } from "@/lib/agent/backend-resolution";
import type { SimHostRuntime, SimHostScope } from "@/lib/sim-hosts/model";
import type { HackathonFunding, HackathonSource, HackathonStatus } from "./shared";

export interface AdminHackathon {
  id: string;
  name: string;
  tagline: string | null;
  brief: string | null;
  joinCode: string;
  /** The status in force now (a live hackathon past its end reads "ended"). */
  status: HackathonStatus;
  durationMinutes: number;
  startedAt: number | null;
  endsAt: number | null;
  pausedRemainingMs: number | null;
  joinsOpen: boolean;
  maxParticipants: number | null;
  settings: HackathonSettings;
  awards: HackathonAward[];
  announcement: HackathonAnnouncement | null;
  relay: { url: string | null; hasSecret: boolean };
  createdAt: number;
}

export interface AdminHackathonSummary extends AdminHackathon {
  participantCount: number;
  projectCount: number;
  submissionCount: number;
}

/** A lineup entry with everything the admin set (never the endpoint key itself). */
export interface AdminModel {
  id: string;
  label: string;
  glyph: string | null;
  description: string | null;
  enabled: boolean;
  sortOrder: number;
  harness: AgentBackend;
  source: HackathonSource;
  baseModelId: string | null;
  apiModelId: string;
  effort: EffortLevel | null;
  endpointBaseUrl: string | null;
  hasEndpointKey: boolean;
  viaRelay: boolean;
  contextTokens: number;
  supportsImages: boolean;
  priceInput: number | null;
  priceCachedInput: number | null;
  priceOutput: number | null;
  budgetUsd: number | null;
  perUserBudgetUsd: number | null;
  funding: HackathonFunding;
  /** Why it can't serve requests right now (a missing sign-in, key or relay), or null. */
  problem: string | null;
  /** List price of everything it has served so far, in millionths of a dollar. */
  spentMicros: number;
}

export interface AdminConnections {
  claude: { connected: boolean; expiresAt: number | null };
  chatgpt: { connected: boolean; accountId: string | null; expiresAt: number | null };
  convex: { connected: boolean; team: string | null };
}

/** A Botflow model the admin can put in the lineup, with its list prices. */
export interface BotflowModelOption {
  id: string;
  displayName: string;
  provider: Provider;
  apiModelId: string;
  contextTokens: number;
  supportsImages: boolean;
  /** USD per million tokens. */
  priceInput: number;
  priceCachedInput: number;
  priceOutput: number;
  /** Botflow has an API key for its provider on this deployment. */
  keyConfigured: boolean;
}

/** GET /api/hackathon-admin/hackathons/[id] */
export interface AdminDetailResponse {
  serverNow: number;
  hackathon: AdminHackathon;
  models: AdminModel[];
  connections: AdminConnections;
  botflowModels: BotflowModelOption[];
  /** The origin contestants' sandboxes call back to (shown in relay setup). */
  origin: string;
  /** A site owner (has the admin panel), not only a hackathon admin. */
  viewerIsOwner: boolean;
  /** Every registered simulator host, for picking the hackathon's own. */
  simHosts: AdminSimHostOption[];
}

/** A simulator host as the hackathon's Settings tab lists it. */
export interface AdminSimHostOption {
  id: string;
  name: string;
  runtime: SimHostRuntime;
  scope: SimHostScope;
  /** In service for everyone (the Simulators tab's switch). */
  serving: boolean;
  macosVersion: string;
  chip: string | null;
}

export interface AdminUsage {
  requests: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokensRead: number;
  cachedTokensWrite: number;
  /** List price of everything, in millionths of a dollar. */
  costMicros: number;
  /** The part a Claude or ChatGPT plan covered. */
  planMicros: number;
  /** The part that was real money. */
  billedMicros: number;
}

export interface AdminProject {
  id: string;
  name: string;
  thumbnailUrl: string | null;
  createdAt: number;
  lastActiveAt: number | null;
  /** The dev server as last reported; `previewUrl` loads in an iframe as is. */
  devServer: { running: boolean; previewUrl: string | null; updatedAt: number | null };
  publishedUrl: string | null;
  /** The agent turn running right now, if any. */
  agent: { backend: AgentBackend; startedAt: number; threadTitle: string | null } | null;
  /** Someone has the project open in the editor right now. */
  open: boolean;
  /** The last thing its owner asked the agent for. */
  lastPrompt: string | null;
  lastModel: string | null;
}

export interface AdminParticipant {
  id: string;
  userId: string;
  /** Name on the board and the stage. */
  name: string;
  email: string | null;
  imageUrl: string | null;
  status: "active" | "removed";
  joinedAt: number;
  budgetUsd: number | null;
  usage: AdminUsage;
  lastActiveAt: number | null;
  /** In the editor, or with an agent working, right now. */
  online: boolean;
  projects: AdminProject[];
  submission: { projectId: string; submittedAt: number | null; note: string | null } | null;
}

export interface AdminEvent {
  id: string;
  type: string;
  at: number;
  userId: string | null;
  /** The contestant's name on the board. */
  who: string | null;
  data: Record<string, unknown>;
}

export interface AdminBucket {
  at: number;
  billedMicros: number;
  planMicros: number;
  tokens: number;
  requests: number;
}

/** GET /api/hackathon-admin/hackathons/[id]/live */
export interface AdminLiveResponse {
  serverNow: number;
  hackathon: AdminHackathon;
  totals: AdminUsage & {
    participants: number;
    online: number;
    projects: number;
    submissions: number;
    agentsRunning: number;
    devServers: number;
  };
  participants: AdminParticipant[];
  events: AdminEvent[];
  buckets: AdminBucket[];
  /** Per lineup entry: list price served, and who paid. */
  models: { id: string; label: string; funding: HackathonFunding; usage: AdminUsage }[];
}

export interface AdminTranscriptMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** Tools the assistant used in this message, in order. */
  tools: string[];
  at: number;
}

/** GET /api/hackathon-admin/hackathons/[id]/participants/[participantId]?projectId= */
export interface AdminParticipantDetail {
  participant: AdminParticipant;
  /** Per lineup entry, for this contestant. */
  usageByModel: { id: string; label: string; funding: HackathonFunding; usage: AdminUsage }[];
  project: AdminProject | null;
  threads: { id: string; title: string | null; updatedAt: number; running: boolean }[];
  /** The most recent thread's conversation, oldest first. */
  transcript: AdminTranscriptMessage[];
}

export interface AdminSubmission {
  participantId: string;
  userId: string;
  name: string;
  imageUrl: string | null;
  note: string | null;
  submittedAt: number | null;
  project: AdminProject;
  /** criterion id → judge → score */
  scores: Record<string, Record<string, number>>;
  /** Weighted total across criteria (judges averaged), and the most it could be. */
  total: number;
  maxTotal: number;
  usage: AdminUsage;
}

/** GET /api/hackathon-admin/hackathons/[id]/judging */
export interface AdminJudgingResponse {
  serverNow: number;
  hackathon: AdminHackathon;
  criteria: NonNullable<HackathonSettings["criteria"]>;
  judges: string[];
  /** Highest total first. */
  submissions: AdminSubmission[];
  /** Contestants who haven't submitted. */
  missing: { participantId: string; name: string; projectCount: number }[];
}
