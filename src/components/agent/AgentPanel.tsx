'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useChat } from '@ai-sdk/react';
import { DefaultChatTransport, isToolUIPart, getToolName, type UIMessage } from 'ai';
import { ArrowUp, Square, Loader2, ListPlus, ImagePlus, Smartphone, Zap } from 'lucide-react';
import { SettingsModal } from '@/components/settings/SettingsModal';
import { cn } from '@/lib/utils';
import { LiveActions } from '@/components/agent/LiveActions';
import { useToast } from '@/components/ui/toast';
import type { ToolCallData } from '@/lib/agent/ui-types';
import { MODEL_CONFIGS, DEFAULT_MODEL_ID, PROVIDER_DISPLAY_NAME, modelSupportsImages, resolveModelId, effectiveContextTokens, type ModelId } from '@/lib/agent/models';
import { ModelSelector } from '@/components/ui/ModelSelector';
import { LimitModal, parseLimitPayload, type LimitReachedPayload } from '@/components/ui/LimitModal';
import { failureFromText, type AgentFailure } from '@/lib/agent/failures';
import { capabilitiesFor } from '@/lib/agent/capabilities';
import {
  FAILURE_PART,
  PROGRESS_PART,
  STATUS_PART,
  STEER_PART,
  WORK_PART,
  type AgentStatus,
  type FailurePartData,
  type ProgressPartData,
  type StartupPhase,
  type SteerPartData,
  type WorkPartData,
} from '@/lib/agent/stream-parts';
import { ImageLightbox } from '@/components/ui/ImageLightbox';
import { isSandboxPlatform } from '@/lib/project-platform';
import type { ProjectPlatform } from '@/lib/project-platform';
import { ANTHROPIC_OAUTH_ENABLED } from '@/lib/feature-flags';
import {
  type AgentBackend,
} from '@/lib/agent/backend-resolution';
import { deriveAgentBackend, describeDerivation } from '@/lib/agent/derive-backend';
import { BackendChip, BackendGlyphInfo } from './BackendBadge';
import { PROJECT_SHARING_CHANGED_EVENT, notifyProjectSharingChanged } from '@/lib/sharing-events';
import {
  ThreadsSheet,
  isBlankThread,
  threadAttention,
  useBackgroundThreadAlerts,
  useThreads,
  type QueueItemSummary,
  type ThreadAttention,
  type ThreadPerson,
  type ThreadUndo,
} from './ThreadsSheet';
import { transcriptHasUnfinishedTail } from '@/lib/agent/transcript-tail';
import { ThreadHeader } from './ThreadHeader';
import { Banner, BannerAction } from './banners/Banner';
import { FailureBanner } from './banners/FailureBanner';
import { ImageStrip } from './composer/ImageStrip';
import { QueueList, type PendingSteer } from './composer/QueueList';
import { UsageFooter, formatTokenCount } from './composer/UsageFooter';
import { useImageAttachments } from './hooks/useImageAttachments';
import { useProviderCreds } from './hooks/useProviderCreds';
import { useHackathon } from '@/components/hackathon/use-hackathon';
import { hackathonModelRef, selectHackathonModel } from '@/lib/hackathon/shared';
import { MessageTimeline } from './timeline/MessageTimeline';
import { StatusLine } from './timeline/StatusLine';

type Props = { className?: string; projectId: string; initialPrompt?: string; platform?: ProjectPlatform };

/** One thread's conversation view. The exported AgentPanel (below) owns the
 *  thread list and mounts one of these per selected thread (keyed, so a
 *  switch is a clean remount; the previous thread's agent keeps running in
 *  the sandbox and is reattached when you come back). */
type ThreadPanelProps = Props & {
  threadId: string;
  /** The thread's model as last known by the thread list. */
  initialModel?: ModelId;
  /** Set when the thread runs a hackathon model: "default" or a lineup entry id. */
  initialHackathonModel?: string | null;
  onOpenThreads: () => void;
  onNewChat: () => void;
  /** Most urgent status among the OTHER threads, for the dot on the threads button. */
  threadsAttention: ThreadAttention | null;
  /** Ask the thread list to refresh (model changed, turn finished, reset). */
  onThreadChanged: () => void;
  /** The thread's live turn (any member's), from the status poll. */
  liveTurnId: string | null;
  /** Which agent is running the live turn, and who started it. */
  liveBackend: AgentBackend | null;
  liveTurnUserId: string | null;
  /** A rewind of this thread that can still be redone. */
  undo: ThreadUndo | null;
  /** When the thread's last turn ended, from the status poll. */
  lastTurnEndedAt: string | null;
  /** Messages waiting for this thread's agent (shared by all members). */
  queue: QueueItemSummary[];
  people: Record<string, ThreadPerson>;
  /** The signed-in user (null until the first poll). */
  me: string | null;
  /** Other members viewing this thread right now. */
  viewerIds: string[];
  /** Filled with this thread's current routing reason, for notes the
   *  container queues into it. */
  routingReasonOut?: React.MutableRefObject<{ threadId: string; reason: string } | null>;
};

/** The Replay backend (recorded turns, no sandbox or model) for UI work. */
const REPLAY_ENABLED = process.env.NEXT_PUBLIC_AGENT_REPLAY_ENABLED === '1';

/**
 * A request that never became a turn (refused, or the network failed) comes
 * back as a response body. Our routes answer `{ error, reason? }`.
 */
function parseRefusal(raw: string): { message: string; reason?: string; retryAfter?: number } {
  try {
    const parsed = JSON.parse(raw) as { error?: string; message?: string; reason?: string; retryAfter?: number };
    return {
      message: parsed.error ?? parsed.message ?? raw,
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(typeof parsed.retryAfter === 'number' ? { retryAfter: parsed.retryAfter } : {}),
    };
  } catch {
    return { message: raw };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyPart = any;

/**
 * Repair orphaned tool calls in the message list before the next API request.
 *
 * When the user clicks Stop (X) mid-stream, the streaming response is aborted.
 * If the abort happened while a tool call was in-flight (state !== 'output-available'),
 * the assistant message has a `tool_use` block with no matching `tool_result`.
 * Anthropic rejects any request containing such a conversation with a 400 error:
 *   "messages: tool_use block must be followed by a tool_result"
 *
 * This function converts orphaned tool parts to plain text notes so the
 * history is always in a state the API accepts.
 */
function repairOrphanedToolCalls(messages: AnyPart[]): AnyPart[] {
  return messages.map((msg: AnyPart) => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.parts)) return msg;

    let changed = false;
    const repairedParts = msg.parts.map((part: AnyPart) => {
      if (!part || typeof part !== 'object') return part;
      const type = String(part.type ?? '');

      // Only care about tool parts (static `tool-<name>` or dynamic `dynamic-tool`)
      if (!type.startsWith('tool-') && type !== 'dynamic-tool') return part;

      // Parts with output are fine; orphaned = no output yet
      const state = String(part.state ?? '');
      if (state === 'output-available' || state === 'output-error') return part;

      const toolName =
        type === 'dynamic-tool'
          ? String(part.toolName ?? 'unknown')
          : type.slice('tool-'.length);

      changed = true;
      return {
        type: 'text',
        text: `[Tool call \`${toolName}\` was interrupted — the agent was stopped before it completed.]`,
      };
    });

    return changed ? { ...msg, parts: repairedParts } : msg;
  });
}

// ============================================================================
// Main AgentPanel
// ============================================================================
function AgentThreadPanel({
  className,
  projectId,
  initialPrompt,
  platform = 'web',
  threadId,
  initialModel,
  initialHackathonModel,
  onOpenThreads,
  onNewChat,
  threadsAttention,
  onThreadChanged,
  liveTurnId,
  liveBackend,
  liveTurnUserId,
  undo,
  lastTurnEndedAt,
  queue,
  people,
  me,
  viewerIds,
  routingReasonOut,
}: ThreadPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const savedIdsRef = useRef<Set<string>>(new Set());
  const [initialized, setInitialized] = useState(false);
  const [actions, setActions] = useState<ToolCallData[]>([]);
  const lastAssistantSavedRef = useRef<{ id: string; hash: string } | null>(null);
  const [model, setModel] = useState<ModelId>(initialModel ?? DEFAULT_MODEL_ID);
  // In a hackathon project a thread can run an entry of the hackathon's
  // lineup instead of `model` ("default" = whichever entry is the default now).
  const [hackathonModel, setHackathonModel] = useState<string | null>(initialHackathonModel ?? null);
  const hackathon = useHackathon(projectId);
  const onThreadChangedRef = useRef(onThreadChanged);
  onThreadChangedRef.current = onThreadChanged;
  /** Clear this thread's unread dot for the current user. */
  const markViewed = useCallback(() => {
    fetch(`/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/viewed`, {
      method: 'POST',
    }).catch(() => {});
  }, [projectId, threadId]);
  const creds = useProviderCreds();
  const { hasOpenAIKey, hasAnthropicKey, hasClaudeOAuth, hasCodexOAuth, hasFireworksKey, hasGoogleKey, hasXaiKey } = creds;
  const [showSettings, setShowSettings] = useState(false);
  const [projectName, setProjectName] = useState<string | null>(null);
  // A request that never became a turn (refused, network). A turn's own
  // failure is saved with its message and read from there (tailFailure).
  const [agentError, setAgentError] = useState<AgentFailure | null>(null);
  // What the status line says: the agent's report from the stream, and
  // before there is a stream, the server's startup step.
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [preStreamPhase, setPreStreamPhase] = useState<StartupPhase | null>(null);
  // Live output of running commands, by tool call id (never saved).
  const [progress, setProgress] = useState<Record<string, string>>({});
  // Set when the stream carried the turn's failure, so the plain error chunk
  // that follows it is not shown a second time.
  const streamFailureRef = useRef(false);
  // Failures the user dismissed (by message id).
  const [dismissedFailure, setDismissedFailure] = useState<string | null>(null);
  const [limitPayload, setLimitPayload] = useState<LimitReachedPayload | null>(null);
  const [userTier, setUserTier] = useState<'free' | 'pro' | 'max'>('free');
  const { toast } = useToast();

  // --- Input state (v6: managed externally) ---
  const [input, setInput] = useState('');

  // --- Image attachments (and, for Swift projects, simulator screenshots) ---
  const isSwift = platform === 'swift';
  const images = useImageAttachments({ projectId, isSwift, toast });
  const pendingImages = images.pendingImages;

  // --- Lightbox state ---
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  // --- Message queue ---

  // --- endTurn detection ---
  const [endTurnCalled, setEndTurnCalled] = useState(false);
  const [showCompletionWarning, setShowCompletionWarning] = useState(false);

  // --- Credit gauge state ---
  // null until the first response, so nothing reads "0% used" while loading.
  const [creditPct, setCreditPct] = useState<number | null>(null);

  // --- Claude plan usage gauge (OAuth subscription only) ---
  // Mirrors Claude Code's /usage numbers: session (5h) and week (7d)
  // utilization of the user's Claude subscription. Only fetched/shown when
  // the turn actually runs on Claude Code via OAuth.
  const [claudePlanUsage, setClaudePlanUsage] = useState<{
    fiveHour: number | null;
    sevenDay: number | null;
  } | null>(null);

  // Sharing: when the owner shares credits, this project's model access
  // follows the OWNER's tier — the server sends sharedTier on the project GET
  // and re-derives it authoritatively per turn. Wins over the personal tier.
  const sharedTierRef = useRef<'pro' | 'max' | null>(null);
  // A project that has ever been shared never runs on ChatGPT (Codex)
  // sign-in: those tokens would sit in a sandbox someone else can reach.
  // Mirrors the server rule (src/lib/sandbox-credentials.ts); refreshed when
  // the share sheet changes membership.
  const [projectShared, setProjectShared] = useState(false);
  const [projectInfoVersion, setProjectInfoVersion] = useState(0);
  useEffect(() => {
    const onSharingChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId?: string }>).detail;
      if (!detail?.projectId || detail.projectId === projectId) setProjectInfoVersion((v) => v + 1);
    };
    window.addEventListener(PROJECT_SHARING_CHANGED_EVENT, onSharingChanged);
    return () => window.removeEventListener(PROJECT_SHARING_CHANGED_EVENT, onSharingChanged);
  }, [projectId]);
  useEffect(() => {
    let cancelled = false;
    fetch(`/api/projects/${encodeURIComponent(projectId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((p: { sharedTier?: string; name?: string; codexBlocked?: boolean } | null) => {
        if (cancelled) return;
        if (typeof p?.name === 'string') setProjectName(p.name);
        setProjectShared(p?.codexBlocked === true);
        if (p?.sharedTier === 'pro' || p?.sharedTier === 'max') {
          sharedTierRef.current = p.sharedTier;
          setUserTier(p.sharedTier);
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projectId, projectInfoVersion]);

  const fetchCredits = useCallback(() => {
    fetch('/api/usage/credits')
      .then(r => r.ok ? r.json() : null)
      .then((d: { pct?: number; tier?: string } | null) => {
        if (d?.pct !== undefined) setCreditPct(d.pct);
        if (!sharedTierRef.current && (d?.tier === 'pro' || d?.tier === 'max')) setUserTier(d.tier as 'pro' | 'max');
      })
      .catch(() => {});
  }, []);

  const fetchClaudePlanUsage = useCallback(() => {
    fetch('/api/usage/claude-plan')
      .then(r => r.ok ? r.json() : null)
      .then((d: { available?: boolean; fiveHour?: number | null; sevenDay?: number | null } | null) => {
        if (d?.available) {
          setClaudePlanUsage({ fiveHour: d.fiveHour ?? null, sevenDay: d.sevenDay ?? null });
        } else {
          setClaudePlanUsage(null);
        }
      })
      .catch(() => {});
  }, []);

  // --- Fetch user tier + credits for model gating ---
  useEffect(() => {
    fetchCredits();
  }, [fetchCredits]);

  // Refresh credits after each completed agent turn
  useEffect(() => {
    const handler = () => fetchCredits();
    window.addEventListener('agent-turn-finished', handler);
    return () => window.removeEventListener('agent-turn-finished', handler);
  }, [fetchCredits]);

  // Pre-fill the input with the conflict-resolution prompt when the GitHub
  // panel's conflict modal asks the assistant to fix things. Scoped to this
  // project so opening a second workspace tab won't cross-fire.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId: string; prompt: string }>).detail;
      if (!detail || detail.projectId !== projectId) return;
      setInput(detail.prompt);
    };
    window.addEventListener('github-conflict-delegate', handler);
    return () => window.removeEventListener('github-conflict-delegate', handler);
  }, [projectId]);

  // Sandbox publish panel "Fix with Agent" — same shape as github-conflict-delegate.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ projectId: string; prompt: string }>).detail;
      if (!detail || detail.projectId !== projectId) return;
      setInput(detail.prompt);
    };
    window.addEventListener('sandbox-build-error-delegate', handler);
    return () => window.removeEventListener('sandbox-build-error-delegate', handler);
  }, [projectId]);

  // Linking a GitHub repo only inserts a DB bookkeeping row — by itself
  // that doesn't run the agent. The github-panel fires this event after a
  // successful link so we can send a [system-note] user message, which
  // both renders as a chip and triggers a real agent turn so it can call
  // askQuestion → setGitAutonomy.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail as
        | { projectId: string; owner: string; name: string }
        | undefined;
      if (!detail || detail.projectId !== projectId) return;
      const text = [
        `[system-note] The user just linked the GitHub repo \`${detail.owner}/${detail.name}\` to this project.`,
        "",
        "Your first task: call the askQuestion tool to ask the user how they want git commits handled. Provide three options:",
        " (a) autonomous — you commit and push on your own after meaningful changes;",
        " (b) manual — you never run git; the user pushes from the panel;",
        " (c) ask-each-time — you confirm with askQuestion before every commit.",
        "",
        "Then call setGitAutonomy with the value they picked ('autonomous', 'manual', or 'ask-each-time').",
        "Do not perform any other work until autonomy is set.",
      ].join("\n");
      sendMessageRef.current({ text });
    };
    window.addEventListener('github-linked', handler);
    return () => window.removeEventListener('github-linked', handler);
  }, [projectId]);

  // --- Provider access for ModelSelector ---
  // Anthropic models need a path that actually runs them. OAuth-only is real
  // access only when the project is a sandbox (Claude Code path); on a
  // WebContainer project, OAuth-only can't run Anthropic models (the OAuth
  // token can't be used as a bare API key, and Claude Code needs a sandbox).
  const providerAccess = useMemo(() => {
    const oauthRunnable =
      ANTHROPIC_OAUTH_ENABLED &&
      Boolean(hasClaudeOAuth) &&
      Boolean(platform && isSandboxPlatform(platform));
    const anthropic = oauthRunnable || hasAnthropicKey || null;
    return {
      openai: (hasCodexOAuth && !projectShared) || hasOpenAIKey || null,
      anthropic,
      fireworks: hasFireworksKey === true ? true : null,
      google: hasGoogleKey === true ? true : null,
      xai: hasXaiKey === true ? true : null,
    };
  }, [
    hasCodexOAuth,
    projectShared,
    hasOpenAIKey,
    hasClaudeOAuth,
    hasAnthropicKey,
    hasFireworksKey,
    hasGoogleKey,
    hasXaiKey,
    platform,
  ]);

  // --- Agent backend is fully derived ---
  // Single source of truth lives in deriveAgentBackend(). Both the chip badge
  // and the transport's routing decision read from this memo. No more separate
  // useState, no more auto-coerce effect, no more confirmation modal — when
  // the user picks a different model, the agent flips silently. Credentials
  // pick the MODE (codex-oauth / byok / platform via the LLM proxy); the
  // backend itself is fully determined by model + platform + flag.
  // --- Hackathon models ---
  // While this project's hackathon is on (clock running or paused) and this
  // user is a contestant, the thread runs a lineup entry: the one it picked,
  // or the default (selectHackathonModel; the server applies the same rule
  // and is the one that decides). The lineup comes from a poll, so a model
  // the organizer switches on, off or swaps shows up here within seconds.
  const hackathonState = hackathon.state;
  const hackathonOn = Boolean(
    hackathonState.hackathon &&
      hackathonState.projectInHackathon &&
      hackathonState.me?.status === 'active' &&
      (hackathonState.hackathon.status === 'live' || hackathonState.hackathon.status === 'paused'),
  );
  const hackathonSelection = useMemo(
    () =>
      hackathonOn && hackathonState.hackathon
        ? selectHackathonModel({
            stored: hackathonModel ? hackathonModelRef(hackathonModel) : model,
            models: hackathonState.models,
            defaultModelId: hackathonState.defaultModelId,
            allowPersonalModels: hackathonState.hackathon.allowPersonalModels,
          })
        : null,
    [hackathonOn, hackathonState.hackathon, hackathonState.models, hackathonState.defaultModelId, hackathonModel, model],
  );
  const hackathonEntry = hackathonSelection?.kind === 'hackathon' ? hackathonSelection.model : null;
  const hackathonPaused = hackathonState.hackathon?.status === 'paused';

  const personalBackend = useMemo(
    () =>
      deriveAgentBackend({
        model,
        platform,
        creds: {
          hasClaudeOAuth: Boolean(hasClaudeOAuth),
          hasAnthropicKey: Boolean(hasAnthropicKey),
          hasCodexOAuth: Boolean(hasCodexOAuth),
          hasOpenAIKey: Boolean(hasOpenAIKey),
          hasFireworksKey: Boolean(hasFireworksKey),
          hasGoogleKey: Boolean(hasGoogleKey),
          hasXaiKey: Boolean(hasXaiKey),
        },
        tier: userTier,
        codexBlocked: projectShared,
      }),
    [
      model,
      platform,
      hasClaudeOAuth,
      hasAnthropicKey,
      hasCodexOAuth,
      projectShared,
      hasOpenAIKey,
      hasFireworksKey,
      hasGoogleKey,
      hasXaiKey,
      userTier,
    ],
  );
  // A hackathon entry names its own agent and needs none of this user's
  // credentials or plan.
  const derivedBackend = useMemo((): ReturnType<typeof deriveAgentBackend> => {
    if (hackathonEntry) {
      if (hackathonPaused) return { backend: hackathonEntry.harness, runnable: false, reason: 'hackathon_paused' };
      if (hackathonEntry.exhausted) return { backend: hackathonEntry.harness, runnable: false, reason: 'hackathon_used_up' };
      return { backend: hackathonEntry.harness, runnable: true, reason: 'hackathon' };
    }
    if (hackathonSelection?.kind === 'none') return { backend: 'opencode', runnable: false, reason: 'hackathon_no_models' };
    return personalBackend;
  }, [hackathonEntry, hackathonPaused, hackathonSelection?.kind, personalBackend]);
  const agentBackend = derivedBackend.backend;
  const supportsImages = hackathonEntry ? hackathonEntry.supportsImages : modelSupportsImages(model);
  const modelLabel = hackathonEntry ? hackathonEntry.label : MODEL_CONFIGS[model].displayName;

  // Claude Code running on the user's Claude subscription (OAuth) — the only
  // case where turns consume their Claude plan instead of platform credits
  // alone, so the only case where the plan-usage gauge is shown.
  const usesClaudePlan = derivedBackend.reason === 'oauth_claude_code';

  useEffect(() => {
    if (!usesClaudePlan) {
      setClaudePlanUsage(null);
      return;
    }
    fetchClaudePlanUsage();
    const handler = () => fetchClaudePlanUsage();
    window.addEventListener('agent-turn-finished', handler);
    return () => window.removeEventListener('agent-turn-finished', handler);
  }, [usesClaudePlan, fetchClaudePlanUsage]);

  // --- Chat segment tracking ---
  // Each message belongs to a segment_id; switching agents mints a new one.
  // We load ALL segments so the user can scroll back through history, but
  // we only SEND the current segment's messages to the agent so the new
  // backend doesn't see foreign tool calls from the prior agent.
  const [currentSegmentId, setCurrentSegmentId] = useState<string | null>(null);
  const segmentByMessageIdRef = useRef<Map<string, string>>(new Map());
  const currentSegmentIdRef = useRef<string | null>(null);
  currentSegmentIdRef.current = currentSegmentId;

  // --- Token tracking ---
  // The real usage number reported by the agent via the transient
  // `data-claude-code-usage` / `data-opencode-usage` part — the agent knows
  // its own context size after any internal compaction, so the bar tracks
  // reality. Until the first usage report arrives: a char/4 estimate of the
  // accumulated message content.
  const [tokenEstimate, setTokenEstimate] = useState(0);
  const [claudeCodeUsage, setClaudeCodeUsage] = useState<{
    tokens: number;
    breakdown: { input: number; output: number; cacheCreate: number; cacheRead: number };
    /** The window the agent itself reports (Codex does). */
    contextWindow?: number;
  } | null>(null);
  const [isCompacting, setIsCompacting] = useState(false);
  // Context meter limit: personal-cred Anthropic turns (Claude OAuth/BYOK →
  // the claude-code backend) get the provider's 1M window, not the 200K
  // platform default — otherwise the meter reads "227k / 200k" on a turn
  // that's perfectly within budget. Display only; billing is server-side.
  const maxTokens =
    derivedBackend.backend === 'codex' && claudeCodeUsage?.contextWindow && claudeCodeUsage.contextWindow > 0
      ? claudeCodeUsage.contextWindow
      : hackathonEntry
        ? hackathonEntry.contextTokens
        : effectiveContextTokens(model, derivedBackend.backend === 'claude-code');

  // --- First message tracking ---
  const [hasAgentResponded, setHasAgentResponded] = useState(false);

  // --- Manual busy state (doesn't flicker between tool rounds) ---
  const [isBusy, setIsBusy] = useState(false);
  const busyDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // --- AbortController for tool calls ---
  const toolAbortRef = useRef<AbortController | null>(null);

  // Turn pin for reattach: set from the turn-status response just before
  // resumeStream(), read by the transport's reconnect request builder. The
  // reattach route 204s unless its record still has this exact turnId, so a
  // NEW turn spawned between the status check and the reattach can never be
  // replayed against the wrong transcript (TOCTOU guard).
  const reattachTurnIdRef = useRef<string | null>(null);

  // --- Auto-continue (self-healing turn completion) ---
  // A turn can end without endTurn for reasons that are NOT the user's
  // problem: the model emitted a text-only step mid-work (nothing for the
  // resubmit helper to fire on), the platform killed a long stream, or a
  // stale resubmit hit the Claude Code replay guard. Instead of stranding
  // the user at the "may not have finished" banner, we silently nudge the
  // agent to continue — hard-capped per user message so a genuinely stuck
  // agent can't loop and burn credits.
  const MAX_AUTO_CONTINUES = 3;
  const autoContinuesUsedRef = useRef(0);
  // True after the user hits Stop — suppresses auto-continue until the next
  // real user message (stopping means "I want it to stop", not "continue").
  const userStoppedRef = useRef(false);
  // Late-bound so useChat's onError (defined below, before sendMessage
  // exists) can trigger a continue.
  const maybeAutoContinueRef = useRef<() => boolean>(() => false);

  // --- Ref that the transport's prepare/fetch closures read at request time.
  //     Holds the project's persisted agent_backend so we route every turn to
  //     the right endpoint. Updates whenever the user (or load) changes the
  //     backend; the transport (a useRef) sees fresh values without rebuild. ---
  const agentBackendRef = useRef<AgentBackend>(agentBackend);
  agentBackendRef.current = agentBackend;
  // Sent with each turn so the server can refuse (instead of silently
  // re-billing) when its routing differs from what this page showed — e.g.
  // the project was shared from another tab, so the ChatGPT plan is off.
  const routingReasonRef = useRef(derivedBackend.reason);
  routingReasonRef.current = derivedBackend.reason;
  // The container queues system notes into this thread; it sends the same
  // acknowledgement (see below, "agent-modal-complete").
  if (routingReasonOut) routingReasonOut.current = { threadId, reason: derivedBackend.reason };
  // Who to name when a request fails before any turn runs. ChatGPT-plan
  // turns talk to OpenAI's ChatGPT backend directly (not the API), so say that.
  const providerLabelRef = useRef('The model provider');
  providerLabelRef.current =
    derivedBackend.reason === 'codex_oauth_opencode'
      ? "OpenAI's ChatGPT service"
      : hackathonEntry
        ? hackathonEntry.label
        : PROVIDER_DISPLAY_NAME[MODEL_CONFIGS[model].provider] ?? 'The model provider';

  // --- Stable transport ref (v6) ---
  // Endpoint is chosen per-request from the derived agent backend (see
  // prepareSendMessagesRequest). Both in-sandbox routes are single-shot: the
  // bridge runs the whole agentic loop inside one POST, so turns are never
  // auto-resubmitted (no sendAutomaticallyWhen). A route that can't run the
  // turn answers 422 with a user-facing error — there is no fallback agent.
  const transportRef = useRef(new DefaultChatTransport({
    api: '/api/agent/opencode',
    body: { projectId, platform, threadId },
    // resumeStream() → GET the reattach route, which replays the current
    // in-sandbox turn's event file (Claude Code or OpenCode — the turn record
    // picks the translator) and follows it while the bridge lives. The
    // recovery logic only calls resumeStream() for in-sandbox turns. A 204
    // (nothing to resume) is a clean no-op.
    prepareReconnectToStreamRequest: () => ({
      api: `/api/agent/claude-code/reattach?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}${
        reattachTurnIdRef.current ? `&turnId=${encodeURIComponent(reattachTurnIdRef.current)}` : ''
      }`,
    }),
    prepareSendMessagesRequest: ({ body, messages }) => {
      const backend = agentBackendRef.current;

      // Scope to the current segment. Segments now only break on explicit
      // Reset (no longer on agent switch), so most of the time this is a
      // no-op and the full history flows through.
      const segment = currentSegmentIdRef.current;
      const segmentMap = segmentByMessageIdRef.current;
      const scoped = segment
        ? messages.filter((m) => {
            const owner = segmentMap.get(m.id);
            // Messages without a known segment are brand-new (just typed).
            return owner === undefined || owner === segment;
          })
        : messages;

      // The bridges take only the user prompt (no messages array); the
      // routes build their own prior-conversation preamble from `scoped`.
      // Repair any orphaned tool calls (tool_use with no tool_result) left by
      // a Stop-button abort mid-stream so that preamble stays coherent.
      const finalMessages = repairOrphanedToolCalls(scoped);

      // `/replay <recording>` plays a recorded turn instead of running one
      // (dev and preview deployments only; see src/lib/agent/replay-fixtures.ts).
      const lastText = finalMessages[finalMessages.length - 1]?.parts?.find((p: AnyPart) => p?.type === 'text')?.text;
      const replay = REPLAY_ENABLED && typeof lastText === 'string' && /^\s*\/replay\b/i.test(lastText);

      return {
        body: { ...(body ?? {}), messages: finalMessages, routingReason: routingReasonRef.current },
        api: replay
          ? '/api/agent/replay'
          : backend === 'claude-code'
            ? '/api/agent/claude-code'
            : backend === 'codex'
              ? '/api/agent/codex'
              : '/api/agent/opencode',
      };
    },
  }));

  const { messages, sendMessage, setMessages, addToolOutput, stop, status, resumeStream } = useChat({
    transport: transportRef.current,
    // Receive Claude Code's transient data parts: real token usage + compact
    // boundaries. These never persist to message.parts (they're `transient: true`
    // server-side), so we capture them here on the live stream and store in
    // local state.
    onData(part) {
      const p = part as { type: string; data?: unknown };
      if (p.type === 'data-claude-code-usage' || p.type === 'data-opencode-usage') {
        const data = p.data as {
          tokens?: number;
          breakdown?: { input: number; output: number; cacheCreate: number; cacheRead: number };
          contextWindow?: number;
        } | undefined;
        if (data && typeof data.tokens === 'number') {
          setClaudeCodeUsage({
            tokens: data.tokens,
            breakdown: data.breakdown ?? { input: 0, output: 0, cacheCreate: 0, cacheRead: 0 },
            ...(typeof data.contextWindow === 'number' ? { contextWindow: data.contextWindow } : {}),
          });
          // Receiving fresh usage means compaction (if any) is done.
          setIsCompacting(false);
        }
      } else if (p.type === 'data-claude-code-compact-boundary' || p.type === 'data-opencode-compact-boundary') {
        const data = p.data as { trigger?: 'manual' | 'auto'; preTokens?: number } | undefined;
        // Reset the bar — claude just compacted; the next usage event will
        // show the new (much smaller) size.
        setClaudeCodeUsage(null);
        setIsCompacting(false);
        toast({
          title: 'Context compacted',
          description: data?.trigger === 'manual'
            ? 'Conversation history summarized to free up context.'
            : `Conversation history auto-summarized at ~${formatTokenCount(data?.preTokens ?? 0)} tokens to free up context.`,
        });
      } else if (p.type === STATUS_PART) {
        // What the agent says it is doing: a startup step, a retry it is
        // making by itself, a compaction, or nothing special.
        const next = p.data as AgentStatus | undefined;
        if (!next || next.state === 'working') setAgentStatus(null);
        else setAgentStatus(next);
        setIsCompacting(next?.state === 'compacting');
        setPreStreamPhase(null);
      } else if (p.type === PROGRESS_PART) {
        const data = p.data as ProgressPartData | undefined;
        if (data?.toolCallId) setProgress((prev) => ({ ...prev, [data.toolCallId]: data.output }));
      } else if (p.type === FAILURE_PART) {
        // The turn's failure is part of its message; the banner reads it there.
        streamFailureRef.current = true;
      }
    },
    onFinish({ message, isAbort }) {
      // Don't clear busy on finish — let debounce handle it
      // (onFinish fires between tool rounds in multi-step, causing premature busy=false)

      if (isAbort) return;

      // Persist final assistant message
      (async () => {
        try {
          await fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ projectId, threadId, message }),
          });
          savedIdsRef.current.add(message.id);
          // Stamp the message with the current segment so subsequent
          // `prepareSendMessagesRequest` calls keep including it in scope.
          if (currentSegmentIdRef.current) {
            segmentByMessageIdRef.current.set(message.id, currentSegmentIdRef.current);
          }
        } catch (err) {
          console.error('Failed to persist assistant message:', err);
        }
      })();

      // The user watched this turn finish — it isn't "unread" for them.
      markViewed();
      onThreadChangedRef.current();

      // Emit event to trigger snapshot capture
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('agent-turn-finished', { detail: { projectId } }));
      }
    },
    onError(error) {
      // Clear busy state on error
      setIsBusy(false);
      if (busyDebounceRef.current) {
        clearTimeout(busyDebounceRef.current);
        busyDebounceRef.current = null;
      }

      const msg = error.message || 'An error occurred. Please try again.';

      // A stale automatic resubmission hit the Claude Code replay guard
      // (409 "Last message must be a user message"). This is a protocol
      // hiccup, not a model/provider failure — recover silently by nudging
      // the session to continue (it resumes via the persisted sessionId)
      // instead of stranding the user at an error banner.
      if (msg.includes('Last message must be a user message')) {
        if (!endTurnCalledRef.current && !maybeAutoContinueRef.current()) {
          setShowCompletionWarning(true);
        }
        return;
      }

      // Another turn is live in this thread (a member's, or a queued one the
      // server just started): move the message we tried to send into the
      // thread's queue instead of showing an error.
      try {
        const parsed = JSON.parse(msg) as { reason?: string };
        if (parsed?.reason?.startsWith('codex_shared_project') || parsed?.reason?.startsWith('codex_blocked_')) {
          // The project is shared now (another tab/device, or a share that
          // failed half-way): re-read it so the model chip shows the real
          // routing, then let the banner below explain.
          notifyProjectSharingChanged(projectId);
        }
        if (parsed?.reason === 'thread_busy') {
          const pending = messagesRef.current[messagesRef.current.length - 1];
          if (pending?.role === 'user') {
            setMessages((prev) => prev.filter((m) => m.id !== pending.id));
            void enqueueOnServerRef.current(pending.parts, pending.id);
          }
          return;
        }
      } catch { /* not JSON, fall through */ }

      // Check for structured limit_reached payload first
      try {
        const parsed = JSON.parse(msg);
        const limitP = parseLimitPayload(parsed);
        if (limitP) {
          setLimitPayload(limitP);
          return;
        }
      } catch { /* not JSON, fall through */ }

      // The turn ran and failed: its failure arrived on the stream just
      // before this error and is shown from the message itself.
      if (streamFailureRef.current) {
        streamFailureRef.current = false;
        return;
      }

      // No turn ran. A refusal from our own routes is already a plain
      // sentence; anything else (a gateway page, a network error) is
      // classified from its text.
      const refusal = parseRefusal(msg);
      setAgentError(
        refusal.reason
          ? { class: 'agent_error', message: refusal.message, code: refusal.reason, retryable: refusal.reason === 'capacity' }
          : failureFromText(refusal.message, { provider: providerLabelRef.current }),
      );
    },
    async onToolCall({ toolCall }) {
      try {
        // Check if abort was requested
        if (toolAbortRef.current?.signal.aborted) {
          addToolOutput({ tool: toolCall.toolName as 'endTurn', toolCallId: toolCall.toolCallId, output: 'Tool execution aborted by user.' });
          return;
        }

        const args = toolCall.input as Record<string, unknown>;

        // --- Handle endTurn tool ---
        if (toolCall.toolName === 'endTurn') {
          setEndTurnCalled(true);
          setShowCompletionWarning(false);
          const summary = String((args as { summary?: string }).summary ?? 'Task completed.');
          addToolOutput({ tool: 'endTurn', toolCallId: toolCall.toolCallId, output: summary });
          return;
        }

        // Record tool invocation. Replace any existing entry for the same
        // toolCallId — for sandbox platforms the messages-derived effect may
        // have already pushed one, and a second blind append would produce a
        // duplicate React key until the next merge.
        setActions((prev) => {
          const idx = prev.findIndex((a) => a.toolCallId === toolCall.toolCallId);
          const entry = {
            toolCallId: toolCall.toolCallId,
            toolName: toolCall.toolName,
            args,
            status: 'invoked' as const,
            startedAt: Date.now(),
          };
          if (idx >= 0) {
            const next = prev.slice();
            next[idx] = entry;
            return next;
          }
          return [...prev, entry];
        });

        // Tools execute inside the sandbox; the client only records the call
        // for Live Actions. (useChat fires onToolCall for every streamed
        // tool-input-available chunk, including the in-sandbox agents'.)
      } catch (err: unknown) {
        console.error('Tool error', err);
        const message = err instanceof Error ? err.message : String(err);
        addToolOutput({ tool: toolCall.toolName as 'endTurn', toolCallId: toolCall.toolCallId, output: `Tool execution failed: ${message}` });
        setActions((prev) => prev.map((a) => a.toolCallId === toolCall.toolCallId ? ({
          ...a,
          status: 'error',
          finishedAt: Date.now(),
          resultPreview: message,
        }) : a));
      }
    },
  });

  // Note: the previous explicit "switch backend" flow (modal + POST to
  // /api/projects/:id/agent-backend) has been replaced by automatic derivation.
  // The user picks a model; deriveAgentBackend decides which agent runs the
  // turn; the chip badge reflects the result. No imperative switch needed.
  // BYOK users who want to override the default go to Settings → Connections.

  // --- Refs for values needed in effects (avoid deps that change every render) ---
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const liveTurnIdRef = useRef(liveTurnId);
  liveTurnIdRef.current = liveTurnId;
  const enqueueOnServerRef = useRef<(parts: UIMessage['parts'], id?: string) => Promise<boolean>>(async () => false);
  // Wrapped so EVERY send through the ref bumps the recovery epoch first
  // (see recoveryEpochRef below): any new outgoing turn supersedes an
  // in-flight reattach recovery. Direct sendMessage() call sites bump
  // explicitly.
  const sendMessageRef = useRef<typeof sendMessage>(sendMessage);
  sendMessageRef.current = (...args: Parameters<typeof sendMessage>) => {
    recoveryEpochRef.current++;
    return sendMessage(...args);
  };
  const endTurnCalledRef = useRef(endTurnCalled);
  endTurnCalledRef.current = endTurnCalled;
  const agentErrorRef = useRef(agentError);
  agentErrorRef.current = agentError;
  const limitPayloadRef = useRef(limitPayload);
  limitPayloadRef.current = limitPayload;
  const isBusyRef = useRef(false);
  isBusyRef.current = isBusy;

  // Silently nudge the agent to finish an interrupted turn. Returns false when
  // continuing would be wrong (user pressed Stop) or the per-message cap is
  // spent — the caller falls back to the visible completion warning.
  // The [system-note] prefix renders as a subtle chip instead of a user bubble.
  const maybeAutoContinue = useCallback((): boolean => {
    if (userStoppedRef.current) return false;
    if (autoContinuesUsedRef.current >= MAX_AUTO_CONTINUES) return false;
    autoContinuesUsedRef.current += 1;
    setShowCompletionWarning(false);
    setIsBusy(true);
    toolAbortRef.current = new AbortController();
    // Both in-sandbox agents have reattach-first recovery, so this nudge only
    // fires after a failed reattach and leans on the resumed session transcript.
    sendMessageRef.current({
      text: '[system-note] Automatic continuation: your previous turn stopped before finishing and could not be re-attached. Your resumed session transcript is the source of truth for what already happened — trust it, do not re-read files or re-verify work it already shows as done. Continue from where it leaves off; if the task is already complete, give a brief summary of what was done.',
    });
    return true;
  }, [MAX_AUTO_CONTINUES]);
  maybeAutoContinueRef.current = maybeAutoContinue;

  // --- Reattach-first recovery (Claude Code + OpenCode) ---
  // Both in-sandbox bridges run detached, so a settled stream usually means
  // the VIEWER's pipe died (route maxDuration), not the turn. Check
  // turn-status; if the turn is alive (or finished unseen), drop the partial
  // assistant tail and resumeStream() — the reattach route replays the turn's
  // event file from zero (through the backend's translator) and follows it
  // live. Only when the turn is truly dead do we fall back to the
  // auto-continue nudge (whose spawn also clears any corpse). This is what
  // makes a >5-minute turn a reconnect instead of a second racing agent.
  const reattachInFlightRef = useRef(false);
  const lastReattachSigRef = useRef<string | null>(null);

  // Send/recovery serialization. Every real outgoing send bumps this BEFORE
  // sendMessage() — synchronously, in the same task as the user's action —
  // and the recovery core re-reads it after each await, yielding
  // ('superseded') if it moved. This closes the gap the tail-id recheck
  // can't: a send scheduled but not yet flushed to messagesRef when the
  // status response lands. A user message always wins over a recovery.
  const recoveryEpochRef = useRef(0);

  // Shared reattach core, used by BOTH recovery triggers (the busy-settle
  // pass below and the mount-time effect further down): ask turn-status
  // whether the project's in-sandbox turn is worth reattaching to; if so,
  // drop the partial assistant tail and resumeStream().
  //
  //   reattached — the replay delivered; the turn is live in the UI again
  //   no-turn    — nothing reattachable FOR THIS TURN (no record, dead, user
  //                stopped, or the record belongs to an earlier turn);
  //                recordExists is true only when a record positively matched
  //                to this turn exists but is dead — the caller may warn
  //   superseded — the transcript tail changed while checking (the user sent
  //                a new message); do nothing, the new turn owns the UI
  //   vanished   — status said active but the reattach 204'd (finish race)
  //   wedged     — no progress since the last cycle; bridge killed
  //   error      — status/reattach unreachable
  //
  // Turn-identity opts (mount-time callers): expectedUserMessageId matches
  // the record's spawning user message against the transcript's trailing user
  // message — the exact-identity check. staleIfStartedBefore (epoch ms) is
  // the fallback for records written before the userMessageId field: treat an
  // active record as another turn's when its startedAt predates the trailing
  // message (each spawn overwrites the record, so the record for THIS message
  // can't be older than it). expectedTailId aborts if the transcript moved on
  // mid-check.
  const reattachToLiveTurn = useCallback(async (
    opts?: {
      expectedUserMessageId?: string;
      staleIfStartedBefore?: number;
      expectedTailId?: string;
    },
  ): Promise<{
    outcome: 'reattached' | 'no-turn' | 'superseded' | 'vanished' | 'wedged' | 'error';
    recordExists: boolean;
  }> => {
    if (reattachInFlightRef.current) return { outcome: 'error', recordExists: false };
    reattachInFlightRef.current = true;
    const epoch = recoveryEpochRef.current;
    try {
      const res = await fetch(
        `/api/agent/claude-code/turn-status?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}`,
      );
      const data = res.ok
        ? ((await res.json()) as {
            active?: boolean;
            turnId?: string | null;
            startedAt?: number | null;
            userMessageId?: string | null;
          })
        : null;
      if (!data) return { outcome: 'error', recordExists: false };
      // The user sent a new message while the status check was in flight —
      // this recovery attempt is about a tail that no longer exists. The
      // epoch check catches sends not yet flushed into messagesRef; the
      // tail-id check catches everything already flushed.
      if (recoveryEpochRef.current !== epoch) {
        return { outcome: 'superseded', recordExists: false };
      }
      if (opts?.expectedTailId) {
        const tail = messagesRef.current[messagesRef.current.length - 1];
        if (tail?.id !== opts.expectedTailId) {
          return { outcome: 'superseded', recordExists: false };
        }
      }
      // Turn identity: prefer the exact user-message match; fall back to the
      // timestamp heuristic only for records that predate the field.
      const foreignTurn = opts?.expectedUserMessageId !== undefined
        && (typeof data.userMessageId === 'string'
          ? data.userMessageId !== opts.expectedUserMessageId
          : typeof opts.staleIfStartedBefore === 'number'
            && typeof data.startedAt === 'number'
            && data.startedAt < opts.staleIfStartedBefore);
      // A record for some OTHER turn is no record at all as far as this
      // recovery is concerned — callers must not warn on its account.
      const recordExists = Boolean(data.turnId) && !foreignTurn;
      if (!data.active || foreignTurn || userStoppedRef.current) {
        return { outcome: 'no-turn', recordExists };
      }
      // No-progress guard: two consecutive reattach cycles with an
      // identical last message means the turn is wedged (bridge alive but
      // silent) — kill it and let the caller fall through to its fallback.
      const msgs = messagesRef.current;
      const last = msgs[msgs.length - 1];
      const sig = `${msgs.length}:${last?.role === 'assistant' ? JSON.stringify(last.parts ?? []).length : 0}`;
      if (lastReattachSigRef.current === sig) {
        fetch('/api/agent/claude-code/stop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ projectId, threadId }),
        }).catch(() => {});
        return { outcome: 'wedged', recordExists };
      }
      lastReattachSigRef.current = sig;
      // Drop the partial assistant tail: the replay rebuilds the whole
      // turn's message from event zero, so keeping the partial would
      // duplicate its parts.
      setMessages(prev => {
        const out = [...prev];
        while (out.length > 0 && out[out.length - 1].role === 'assistant') out.pop();
        return out;
      });
      // Pin the reattach to the exact turn the status check validated — a
      // turn spawned between these two requests 204s instead of replaying.
      reattachTurnIdRef.current = typeof data.turnId === 'string' ? data.turnId : null;
      setIsBusy(true);
      toolAbortRef.current = new AbortController();
      await resumeStream();
      // Give React a beat to flush the resumed stream into state, then
      // check whether anything actually streamed. A rebuilt assistant
      // tail means the reattach delivered — the next busy-settle pass
      // re-evaluates (endTurn → done; cut again → reattach again).
      await new Promise<void>(r => setTimeout(r, 150));
      const nowLast = messagesRef.current[messagesRef.current.length - 1];
      if (nowLast?.role === 'assistant') return { outcome: 'reattached', recordExists };
      // 204 — the turn vanished between status check and reattach.
      setIsBusy(false);
      return { outcome: 'vanished', recordExists };
    } catch {
      return { outcome: 'error', recordExists: false };
    } finally {
      reattachInFlightRef.current = false;
    }
  }, [projectId, threadId, resumeStream, setMessages]);

  const attemptTurnRecovery = useCallback(async () => {
    if (userStoppedRef.current) return;
    if (reattachInFlightRef.current) return;
    const { outcome } = await reattachToLiveTurn();
    if (outcome === 'reattached') return;
    // A user message arrived mid-recovery — its turn owns the flow now;
    // neither a nudge nor a warning belongs to this stale attempt.
    if (outcome === 'superseded') return;
    if (userStoppedRef.current || endTurnCalledRef.current) return;
    if (!maybeAutoContinue()) {
      setShowCompletionWarning(true);
    }
  }, [maybeAutoContinue, reattachToLiveTurn]);

  // --- Mount-time reattach ---
  // The busy-settle recovery below only fires on a busy→idle transition,
  // which a fresh mount never produces: after a page reload mid-turn the
  // detached bridge keeps working, but the panel rehydrates from the DB
  // (user message only — assistant messages persist in onFinish) and sits
  // there looking idle. So once the transcript loads, if it ends on a user
  // message (the tell for a turn that never finished persisting), ask the
  // turn registry. A live turn reattaches exactly like a mid-session cut:
  // the replay rebuilds the lost tool calls from event zero and follows the
  // stream to endTurn. A dead-but-recent turn gets the visible completion
  // warning instead of a silent auto-continue — a cold mount is too
  // ambiguous to spend an agent turn without the user's say-so.
  const mountReattachAttemptedRef = useRef(false);
  useEffect(() => {
    if (!initialized || mountReattachAttemptedRef.current) return;
    mountReattachAttemptedRef.current = true;
    const msgs = messagesRef.current;
    if (!transcriptHasUnfinishedTail(msgs)) return;
    // Turn identity: only reattach to the record spawned BY the trailing
    // user message (exact id match, stored in the turn record). Records
    // written before the userMessageId field fall back to a createdAt
    // heuristic — the 60s grace absorbs clock skew and the persist/spawn
    // race. expectedTailId aborts the attempt if the user sends a new
    // message while the status check is in flight.
    const tail = msgs[msgs.length - 1] as { id: string; createdAt?: string | number | Date };
    const tailCreatedAtMs = tail?.createdAt ? new Date(tail.createdAt).getTime() : NaN;
    void (async () => {
      const { outcome, recordExists } = await reattachToLiveTurn({
        expectedUserMessageId: tail.id,
        expectedTailId: tail.id,
        staleIfStartedBefore: Number.isFinite(tailCreatedAtMs)
          ? tailCreatedAtMs - 60_000
          : undefined,
      });
      // Nothing live to show — but if THIS turn's record exists (and is
      // dead), the turn really did die unfinished; let the user decide
      // whether to continue. (No record, or another turn's record = stay
      // quiet rather than nag on every open.) Re-check the tail so a
      // message the user sent meanwhile never gets a stale warning.
      if (outcome !== 'reattached' && outcome !== 'error' && outcome !== 'superseded' && recordExists) {
        const nowTail = messagesRef.current[messagesRef.current.length - 1];
        if (nowTail?.id === tail.id) setShowCompletionWarning(true);
      }
    })();
  }, [initialized, reattachToLiveTurn]);

  // --- Debounced busy state: goes true immediately on activity, only goes false after a delay ---
  useEffect(() => {
    const active = status === 'streaming' || status === 'submitted';
    if (active) {
      if (busyDebounceRef.current) {
        clearTimeout(busyDebounceRef.current);
        busyDebounceRef.current = null;
      }
      setIsBusy(true);
      if (!toolAbortRef.current || toolAbortRef.current.signal.aborted) {
        toolAbortRef.current = new AbortController();
      }
    } else {
      // Delay clearing busy to absorb gaps between tool rounds (2s debounce)
      if (busyDebounceRef.current) clearTimeout(busyDebounceRef.current);
      busyDebounceRef.current = setTimeout(() => {
        setIsBusy(false);
        busyDebounceRef.current = null;
      }, 2000);
    }
  }, [status]);

  const isAgentWorking = isBusy;

  // --- First-turn detection ---
  // True while the agent is working on the very first message of a brand-new
  // project (exactly one user message when the turn starts). The workspace
  // uses this to veil the preview during the initial build — and ONLY then;
  // follow-up turns never blur.
  const [isFirstTurn, setIsFirstTurn] = useState(false);
  const prevBusyForFirstTurnRef = useRef(false);
  useEffect(() => {
    if (isBusy && !prevBusyForFirstTurnRef.current) {
      const userCount = messagesRef.current.filter((m) => m.role === 'user').length;
      setIsFirstTurn(userCount <= 1);
    } else if (!isBusy) {
      setIsFirstTurn(false);
    }
    prevBusyForFirstTurnRef.current = isBusy;
  }, [isBusy]);

  // Emit custom event when busy state changes (workspace listens for preview loading state)
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('agent-busy-change', { detail: { isBusy, isFirstTurn } }));
    }
  }, [isBusy, isFirstTurn]);

  // --- Interrupted-turn recovery ---
  // When busy truly settles to false (debounced) and endTurn wasn't called,
  // the turn was cut short (text-only step, truncated stream, killed route).
  // Queued user messages take precedence — they continue the conversation
  // anyway. Otherwise try a capped silent auto-continue; only when that's
  // exhausted (or the user pressed Stop / an error banner is showing) fall
  // back to the visible "Agent may not have finished" warning.
  const prevBusyRef = useRef(false);
  useEffect(() => {
    // Detect transition from busy → not busy (the real end of agent work)
    if (prevBusyRef.current && !isBusy) {
      // Queued messages are started server-side when the turn ends.
      if (
        !endTurnCalledRef.current
        && !agentErrorRef.current
        && !limitPayloadRef.current
        && messagesRef.current.some(m => m.role === 'assistant')
      ) {
        // Reattach-first for Claude Code; falls back to the auto-continue
        // nudge (and finally the visible warning) when there's nothing live.
        void attemptTurnRecovery();
      }
    }
    prevBusyRef.current = isBusy;
  }, [isBusy, attemptTurnRecovery]); // Only trigger on actual busy state transitions

  // Track first response — only check when message count changes
  useEffect(() => {
    if (!hasAgentResponded && messagesRef.current.some(m => m.role === 'assistant')) {
      setHasAgentResponded(true);
    }
  }, [messages.length, hasAgentResponded]);

  // Reset endTurn tracking when a new user message is sent
  // Refs shared between this turn-reset effect and the messages-derived effect
  // below. Declared up-front so both effects can reference them safely.
  const seenServerToolsRef = useRef<Set<string>>(new Set());
  const endTurnSeenRef = useRef(false);

  const lastMsgIdRef = useRef<string | null>(null);
  useEffect(() => {
    const msgs = messagesRef.current;
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg?.role === 'user' && lastMsg.id !== lastMsgIdRef.current) {
      lastMsgIdRef.current = lastMsg.id;
      // Reset the messages-derived effect's "have I already seen endTurn"
      // flag so a fresh endTurn for the new turn is detected.
      endTurnSeenRef.current = false;
      setEndTurnCalled(false);
      setShowCompletionWarning(false);
      // New turn → fresh no-progress baseline for the reattach guard.
      lastReattachSigRef.current = null;
    }
  }, [messages.length]);

  // For server-executed tools (sandbox platforms) onToolCall does not fire.
  // Derive endTurn detection and live action entries from the streamed message parts.
  //
  // Performance note: this effect depends on `messages`, whose reference changes
  // on every streaming chunk. We rely on `seenServerToolsRef` to skip already-
  // processed (toolCallId, state) pairs, and we ONLY call setState when something
  // actually changed — otherwise we'd burn a render per chunk for no work.
  useEffect(() => {
    if (!platform || !isSandboxPlatform(platform)) return;
    let endTurnFound = false;
    const newActions: ToolCallData[] = [];
    for (const m of messages) {
      if (m.role !== 'assistant') continue;
      // The step's work item, when the turn has them: what an edit changed.
      const work = new Map<string, WorkPartData['item']>();
      for (const part of m.parts) {
        if (part.type === WORK_PART) {
          const item = (part as { data?: WorkPartData }).data?.item;
          if (item?.id) work.set(item.id, item);
        }
      }
      for (const part of m.parts) {
        if (!isToolUIPart(part)) continue;
        const toolName = getToolName(part);
        const tc = part as { toolCallId?: string; state?: string; input?: unknown; output?: unknown };
        const toolCallId = tc.toolCallId ?? '';
        const state = tc.state ?? '';
        // endTurn is a control-flow signal, not a visible action — skip it in
        // EVERY state so it never lands in Live Actions. Previously only the
        // final 'output-available' state was skipped; the earlier
        // 'input-available' event pushed endTurn with status 'invoked' (spinner)
        // and the later 'output-available' event hit this `continue` without
        // ever clearing it. endTurn is fire-and-forget, so nothing updates that
        // entry afterwards and the spinner runs forever.
        if (toolName === 'endTurn') {
          if (state === 'output-available') endTurnFound = true;
          continue;
        }
        const item = work.get(toolCallId);
        // The work item can land a moment after the tool's result.
        const key = `${toolCallId}:${state}:${item?.status ?? ''}`;
        if (seenServerToolsRef.current.has(key)) continue;
        seenServerToolsRef.current.add(key);
        const edited = item?.kind === 'file_change' && item.files?.length === 1 ? item.files[0] : null;
        const fileChange = edited
          ? { filePath: edited.path, additions: edited.additions, deletions: edited.deletions, diff: edited.diff }
          : undefined;

        const args = (tc.input ?? {}) as Record<string, unknown>;
        const isDone = state === 'output-available';
        const isError = state === 'output-error';

        if (state === 'input-streaming' || state === 'input-available') {
          newActions.push({
            toolCallId,
            toolName,
            args,
            status: 'invoked',
            ...(fileChange ? { fileChange } : {}),
            startedAt: Date.now(),
          });
        } else if (isDone || isError) {
          let preview = '';
          let derivedStatus: 'success' | 'error' = isError ? 'error' : 'success';
          try {
            const out = (tc.output as unknown) ?? '';
            if (typeof out === 'object' && out !== null) {
              const o = out as Record<string, unknown>;
              // For structured tool results use the human-readable message and
              // derive success/error from the `ok` field (server tools like
              // convexDeploy return { ok, message } even when !ok so state is
              // still 'output-available').
              if ('ok' in o) {
                if (!o.ok) derivedStatus = 'error';
                preview = typeof o.message === 'string' ? o.message : JSON.stringify(o);
              } else {
                preview = JSON.stringify(out);
              }
            } else {
              preview = typeof out === 'string' ? out : JSON.stringify(out);
            }
          } catch { preview = ''; }
          newActions.push({
            toolCallId,
            toolName,
            args,
            status: derivedStatus,
            ...(fileChange ? { fileChange } : {}),
            startedAt: Date.now(),
            finishedAt: Date.now(),
            resultPreview: preview.slice(0, 400),
          });
        }
      }
    }
    // Only call setEndTurnCalled when the value actually changes. React bails
    // out on Object.is matches, but we shouldn't depend on that; calling
    // setState every chunk during streaming is wasteful and a known source of
    // "Maximum update depth exceeded" when other effects react to those calls.
    if (endTurnFound && !endTurnSeenRef.current) {
      endTurnSeenRef.current = true;
      setEndTurnCalled(true);
      setShowCompletionWarning(false);
    }
    if (newActions.length > 0) {
      setActions(prev => {
        // Merge: replace existing entries with same toolCallId, append new.
        const map = new Map(prev.map(a => [a.toolCallId, a]));
        for (const na of newActions) map.set(na.toolCallId, na);
        return Array.from(map.values());
      });
    }
  }, [messages, platform]);

  // Estimate total tokens in conversation (messages + system prompt + tools overhead)
  // Only recalculate when message count changes (not on every content update during streaming)
  useEffect(() => {
    const SYSTEM_PROMPT_TOKENS = 4500;
    const TOOLS_TOKENS = 800;
    let msgTokens = 0;
    for (const msg of messagesRef.current) {
      for (const part of msg.parts) {
        if (part.type === 'text') {
          msgTokens += Math.ceil(part.text.length / 4);
        } else if (isToolUIPart(part)) {
          const toolStr = JSON.stringify(part);
          msgTokens += Math.ceil(toolStr.length / 4);
        }
      }
      msgTokens += 4;
    }
    setTokenEstimate(SYSTEM_PROMPT_TOKENS + TOOLS_TOKENS + msgTokens);
  }, [messages.length]);

  // Remove only the "prompt" query param from the URL without reloading
  const removePromptFromUrl = useCallback(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('prompt')) {
        url.searchParams.delete('prompt');
        window.history.replaceState({}, document.title, url.toString());
      }
    } catch {}
  }, []);

  // Load initial chat history (all segments, for display). The transport's
  // prepareSendMessagesRequest scopes outgoing messages to the current segment.
  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const res = await fetch(
          `/api/chat?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}&includeAllSegments=true`,
        );
        if (!res.ok) throw new Error('Failed to load chat');
        const data = await res.json();
        if (cancelled) return;
        if (typeof data?.currentSegmentId === 'string') {
          setCurrentSegmentId(data.currentSegmentId);
        }
        if (typeof data?.model === 'string') {
          setModel(resolveModelId(data.model));
        }
        if (data && 'hackathonModel' in data) {
          setHackathonModel(typeof data.hackathonModel === 'string' ? data.hackathonModel : null);
        }
        if (Array.isArray(data?.messages)) {
          setMessages(data.messages);
          const ids = new Set<string>();
          const segMap = new Map<string, string>();
          for (const m of data.messages) {
            ids.add(m.id);
            if (typeof m.segmentId === 'string') segMap.set(m.id, m.segmentId);
          }
          savedIdsRef.current = ids;
          segmentByMessageIdRef.current = segMap;
          const lastAssistant = [...data.messages].reverse().find((m: { role: string }) => m.role === 'assistant');
          if (lastAssistant) {
            try {
              lastAssistantSavedRef.current = { id: lastAssistant.id, hash: JSON.stringify(lastAssistant.parts ?? lastAssistant.content).slice(-512) };
            } catch {
              lastAssistantSavedRef.current = { id: lastAssistant.id, hash: String(lastAssistant.parts ?? lastAssistant.content) };
            }
          }
          // hasAgentResponded should reflect the current segment only.
          const currentAssistant = data.messages.find((m: { role: string; segmentId?: string }) =>
            m.role === 'assistant' && (!data.currentSegmentId || m.segmentId === data.currentSegmentId),
          );
          if (currentAssistant) setHasAgentResponded(true);
        }
      } catch (err) {
        console.warn('No existing chat or failed to load:', err);
      } finally {
        if (!cancelled) setInitialized(true);
      }
    }
    load();
    markViewed();
    return () => { cancelled = true; };
  }, [projectId, threadId, setMessages, markViewed]);

  // Persist new messages — only when message count changes (not during streaming content updates)
  useEffect(() => {
    if (!initialized) return;
    async function persistNewMessages() {
      for (const m of messagesRef.current) {
        if (m.role === 'assistant') continue; // Assistant messages are persisted in onFinish
        if (!savedIdsRef.current.has(m.id)) {
          try {
            await fetch('/api/chat', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ projectId, threadId, message: m }),
            });
            savedIdsRef.current.add(m.id);
            if (currentSegmentIdRef.current) {
              segmentByMessageIdRef.current.set(m.id, currentSegmentIdRef.current);
            }
          } catch (err) {
            console.error('Failed to persist message:', err);
          }
        }
      }
    }
    void persistNewMessages();
  }, [messages.length, projectId, threadId, initialized]);

  // Initial prompt submission — fire once when initialized with no existing messages
  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (initialized && initialPrompt && !initialPromptSentRef.current && messagesRef.current.length === 0) {
      initialPromptSentRef.current = true;
      setTimeout(() => {
        // Pick up any images attached on the landing page
        let fileParts: Array<{ type: 'file'; mediaType: string; url: string; filename?: string }> | undefined;
        try {
          const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('botflow_pending_images') : null;
          if (raw) {
            sessionStorage.removeItem('botflow_pending_images');
            fileParts = JSON.parse(raw) as typeof fileParts;
          }
        } catch {}
        sendMessageRef.current({ text: initialPrompt, files: fileParts ?? undefined });
        removePromptFromUrl();
      }, 0);
    }
  }, [initialized, initialPrompt, removePromptFromUrl]);

  // Keep scrolled to bottom on new messages or actions
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, actions.length]);

  // --- Submit handler ---
  // --- Shared thread: server queue, following other members' turns ---
  const onThreadChangedRefForQueue = onThreadChangedRef;
  /** Put a user message in this thread's server-side queue. */
  const enqueueOnServer = useCallback(
    async (parts: UIMessage['parts'], existingId?: string): Promise<boolean> => {
      if (parts.length === 0) return false;
      const message = { id: existingId ?? crypto.randomUUID(), role: 'user' as const, parts };
      try {
        const res = await fetch(
          `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/queue`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, routingReason: routingReasonRef.current }) },
        );
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as { error?: string };
          toast({ title: 'Could not queue your message', description: body.error });
          return false;
        }
        onThreadChangedRefForQueue.current();
        return true;
      } catch {
        toast({ title: 'Could not queue your message' });
        return false;
      }
    },
    [projectId, threadId, toast, onThreadChangedRefForQueue],
  );

  /** Replace the transcript with the thread's saved messages (the DB is the
   *  source of truth once several members and server-started turns write it). */
  const reloadMessages = useCallback(async (): Promise<UIMessage[] | null> => {
    try {
      const res = await fetch(
        `/api/chat?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}&includeAllSegments=true`,
      );
      if (!res.ok) return null;
      const data = await res.json();
      if (!Array.isArray(data?.messages)) return null;
      if (typeof data.currentSegmentId === 'string') setCurrentSegmentId(data.currentSegmentId);
      const segMap = new Map<string, string>();
      for (const m of data.messages) if (typeof m.segmentId === 'string') segMap.set(m.id, m.segmentId);
      savedIdsRef.current = new Set(data.messages.map((m: { id: string }) => m.id));
      segmentByMessageIdRef.current = segMap;
      setMessages(data.messages);
      return data.messages as UIMessage[];
    } catch {
      return null;
    }
  }, [projectId, threadId, setMessages]);

  // Follow a turn this viewer didn't start (another member's, or one the
  // server started from the queue): pull the saved prompt, then reattach to
  // the live event stream — the same replay path as recovery.
  const followedTurnRef = useRef<string | null>(null);
  useEffect(() => {
    // Our own stream's assistant message carries its turn id ("turn-<id>"),
    // so a turn we're already streaming is never re-followed.
    const tail = messages[messages.length - 1];
    if (tail?.role === 'assistant' && tail.id.startsWith('turn-')) {
      followedTurnRef.current = tail.id.slice('turn-'.length);
    }
  }, [messages]);
  useEffect(() => {
    if (!initialized || !liveTurnId) return;
    if (followedTurnRef.current === liveTurnId) return;
    if (status === 'streaming' || status === 'submitted' || isBusyRef.current || reattachInFlightRef.current) return;
    followedTurnRef.current = liveTurnId;
    void (async () => {
      const fresh = await reloadMessages();
      const lastUser = fresh ? [...fresh].reverse().find((m) => m.role === 'user') : undefined;
      userStoppedRef.current = false;
      await reattachToLiveTurn(lastUser ? { expectedUserMessageId: lastUser.id } : undefined);
    })();
  }, [initialized, liveTurnId, status, reloadMessages, reattachToLiveTurn]);

  // A turn ended that this viewer didn't watch to the end (or at all): the
  // server saved its reply — reload so everyone converges on the same history.
  const lastEndedSeenRef = useRef<string | null>(lastTurnEndedAt);
  useEffect(() => {
    if (!initialized || !lastTurnEndedAt || lastTurnEndedAt === lastEndedSeenRef.current) return;
    lastEndedSeenRef.current = lastTurnEndedAt;
    if (status === 'streaming' || status === 'submitted' || isBusyRef.current) return;
    void reloadMessages();
  }, [initialized, lastTurnEndedAt, status, reloadMessages]);

  const removeQueued = useCallback(async (queueId: string) => {
    await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(queueId)}`,
      { method: 'DELETE' },
    ).catch(() => {});
    onThreadChangedRefForQueue.current();
  }, [projectId, threadId, onThreadChangedRefForQueue]);

  // Backstop: messages waiting on an idle thread (the end-of-turn notify was
  // lost, or a capacity refusal put one back) — nudge the server to start one.
  const lastDrainNudgeRef = useRef(0);
  useEffect(() => {
    if (queue.length === 0 || liveTurnId || isBusyRef.current) return;
    if (!queue.some((q) => q.status === 'queued')) return;
    if (Date.now() - lastDrainNudgeRef.current < 15_000) return;
    lastDrainNudgeRef.current = Date.now();
    fetch(
      `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/queue/drain`,
      { method: 'POST' },
    )
      .then(() => onThreadChangedRefForQueue.current())
      .catch(() => {});
  }, [queue, liveTurnId, projectId, threadId, onThreadChangedRefForQueue]);

  enqueueOnServerRef.current = enqueueOnServer;

  // --- Steering: send a message INTO the running turn ---
  // The agent reads it at its next step instead of after the turn ends. Only
  // offered when the agent running the turn supports it and this user
  // started the turn (it runs on their account); the server queues the
  // message instead whenever it cannot be delivered, so nothing is lost.
  const [pendingSteers, setPendingSteers] = useState<PendingSteer[]>([]);
  const steerNow = useCallback(async (text: string): Promise<void> => {
    const id = crypto.randomUUID();
    setPendingSteers((prev) => [...prev, { id, text }]);
    let delivered = false;
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/steer`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, text, routingReason: routingReasonRef.current }) },
      );
      const data = (await res.json().catch(() => ({}))) as { delivered?: boolean; error?: string };
      if (!res.ok) toast({ title: 'Could not send your message', description: data.error });
      delivered = res.ok && data.delivered === true;
    } catch {
      toast({ title: 'Could not send your message' });
    }
    // Not delivered into the turn: the server queued it, and it shows there.
    if (!delivered) setPendingSteers((prev) => prev.filter((s) => s.id !== id));
    onThreadChangedRefForQueue.current();
  }, [projectId, threadId, toast, onThreadChangedRefForQueue]);

  // A steer leaves the "waiting to be read" list when the agent reads it
  // (it then appears in the transcript) or when the turn is over.
  useEffect(() => {
    if (pendingSteers.length === 0) return;
    const read = new Set<string>();
    for (const part of messages[messages.length - 1]?.parts ?? []) {
      if (part.type === STEER_PART) {
        const id = (part as { data?: SteerPartData }).data?.id;
        if (id) read.add(id);
      }
    }
    if (read.size > 0) setPendingSteers((prev) => prev.filter((s) => !read.has(s.id)));
  }, [messages, pendingSteers.length]);
  useEffect(() => {
    if (!isBusy && !liveTurnId) setPendingSteers([]);
  }, [isBusy, liveTurnId]);

  // What the agent running this thread can do (src/lib/agent/capabilities.ts).
  const capabilities = capabilitiesFor(liveBackend ?? agentBackend);
  const turnIsMine = liveTurnId ? liveTurnUserId === me : true;
  const canSteer = capabilities.steering && turnIsMine && (isBusy || Boolean(liveTurnId));

  const sendQueuedNow = useCallback(async (item: QueueItemSummary) => {
    // Take it off the queue first; if that fails it is already starting.
    const res = await fetch(
      `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/queue/${encodeURIComponent(item.id)}`,
      { method: 'DELETE' },
    ).catch(() => null);
    if (!res?.ok) {
      onThreadChangedRefForQueue.current();
      return;
    }
    await steerNow(item.text);
  }, [projectId, threadId, steerNow, onThreadChangedRefForQueue]);

  const submitMessage = useCallback(async (mode: 'send' | 'steer') => {
    const text = input.trim();
    const hasImages = pendingImages.length > 0;
    if (!text && !hasImages) return;

    // The derivation is the gate: there is no fallback agent, so a model this
    // user can't run (missing credentials, plan too low) is refused up front
    // with the same explanation the backend chip shows.
    if (!derivedBackend.runnable) {
      const copy = describeDerivation(derivedBackend.reason);
      toast({ title: copy.title, description: copy.body });
      return;
    }

    // Warn if model doesn't support images but images are attached
    if (hasImages && !supportsImages) {
      toast({ title: `${modelLabel} doesn't support images — images will be ignored` });
    }

    // Busy thread (this viewer's turn or anyone's) → the message waits in
    // the thread's server-side queue and starts when the running turn ends,
    // unless the user chose to send it into the turn.
    const busy = isAgentWorking || Boolean(liveTurnIdRef.current);

    if (busy && mode === 'steer' && text && !hasImages) {
      setInput('');
      removePromptFromUrl();
      await steerNow(text);
      return;
    }

    const fileParts = await images.takeImages();

    if (busy) {
      setInput('');
      removePromptFromUrl();
      await enqueueOnServer([...fileParts, ...(text ? [{ type: 'text' as const, text }] : [])]);
      return;
    }

    setAgentError(null);
    setDismissedFailure(null);
    setEndTurnCalled(false);
    setShowCompletionWarning(false);
    setIsBusy(true);
    // Fresh user message → fresh auto-continue budget, and any prior Stop no
    // longer applies.
    userStoppedRef.current = false;
    autoContinuesUsedRef.current = 0;
    toolAbortRef.current = new AbortController();
    recoveryEpochRef.current++; // a real user send supersedes any in-flight recovery
    sendMessage({ text, files: fileParts.length > 0 ? fileParts : undefined });
    setInput('');
    removePromptFromUrl();
  }, [supportsImages, modelLabel, derivedBackend.runnable, derivedBackend.reason, isAgentWorking, input, pendingImages.length, images, sendMessage, removePromptFromUrl, toast, enqueueOnServer, steerNow]);

  const onFormSubmit = useCallback((e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submitMessage('send');
  }, [submitMessage]);

  // --- Re-prompt for lazy completion ---
  const handleReprompt = useCallback(() => {
    setShowCompletionWarning(false);
    setEndTurnCalled(false);
    setIsBusy(true);
    // Manual re-prompt = explicit user intent to continue: clear the Stop
    // latch and refill the auto-continue budget.
    userStoppedRef.current = false;
    autoContinuesUsedRef.current = 0;
    toolAbortRef.current = new AbortController();
    recoveryEpochRef.current++;
    sendMessage({ text: 'You stopped without calling endTurn. Please continue or call endTurn if done.' });
  }, [sendMessage]);

  // --- Token usage bar ---
  // For Claude Code projects we have authoritative usage from the SDK; use it
  // when present so the bar reflects the real (post-compaction) context size.
  // Falls back to our char/4 estimate before the first turn completes.
  const displayedTokens = (agentBackend === 'claude-code' || agentBackend === 'opencode' || agentBackend === 'codex') && claudeCodeUsage
    ? claudeCodeUsage.tokens
    : tokenEstimate;

  const placeholder = useMemo(() => 'Ask Botflow...', []);

  // --- Handle input change ---
  const handleInputChange = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setInput(e.target.value);
  }, []);

  // --- Before the stream: what the server is doing to start the turn ---
  // Waking the sandbox, installing or launching the agent all happen before
  // there is a stream to report on. The starters record each step
  // (src/lib/agent/startup-phase.ts); read it while the request is pending.
  useEffect(() => {
    if (status !== 'submitted') {
      setPreStreamPhase(null);
      return;
    }
    let cancelled = false;
    const read = async () => {
      try {
        const res = await fetch(
          `/api/agent/claude-code/turn-status?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}`,
        );
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { startupPhase?: StartupPhase | null };
        if (!cancelled) setPreStreamPhase(data.startupPhase ?? null);
      } catch { /* display only */ }
    };
    const first = setTimeout(read, 600);
    const timer = setInterval(read, 1500);
    return () => {
      cancelled = true;
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [status, projectId, threadId]);

  // When the agent goes quiet, so does its status and any live output.
  useEffect(() => {
    if (!isBusy) {
      setAgentStatus(null);
      setProgress({});
    }
  }, [isBusy]);

  // --- The newest turn's failure ---
  // A failed turn's reason is saved with its message, so everyone viewing
  // the thread (and a reload) sees the same thing. It is shown as a banner
  // while that turn is still the last thing in the chat.
  const tailFailure = useMemo((): { id: string; failure: AgentFailure } | null => {
    const last = messages[messages.length - 1];
    if (!last || last.role !== 'assistant') return null;
    const part = last.parts.find((p) => p.type === FAILURE_PART) as { data?: FailurePartData } | undefined;
    const failure = part?.data?.failure;
    return failure && failure.class !== 'stopped' ? { id: last.id, failure } : null;
  }, [messages]);
  const shownFailure =
    agentError ?? (tailFailure && tailFailure.id !== dismissedFailure && !isAgentWorking ? tailFailure.failure : null);

  /** Send the last user message again. */
  const retryLastMessage = useCallback(() => {
    setAgentError(null);
    if (tailFailure) setDismissedFailure(tailFailure.id);
    const lastUser = [...messagesRef.current].reverse().find((m) => m.role === 'user');
    const textPart = lastUser?.parts.find((p) => p.type === 'text');
    const text = textPart && 'text' in textPart ? textPart.text : '';
    if (!text) return;
    setIsBusy(true);
    userStoppedRef.current = false;
    toolAbortRef.current = new AbortController();
    recoveryEpochRef.current++;
    sendMessage({ text });
  }, [sendMessage, tailFailure]);

  /** A "continue" that starts by itself when the usage limit resets. It sits
   *  in the thread's queue until then, where it can be removed. */
  const resumeAtReset = useCallback(async (resetAt: string) => {
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/queue`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: {
              id: crypto.randomUUID(),
              role: 'user',
              parts: [{ type: 'text', text: '[system-note] The usage limit that stopped your last turn has reset. Continue from where you left off; if the task was already complete, say so briefly.' }],
            },
            routingReason: routingReasonRef.current,
            notBefore: resetAt,
          }),
        },
      );
      if (!res.ok) toast({ title: 'Could not schedule the resume' });
    } catch {
      toast({ title: 'Could not schedule the resume' });
    }
    onThreadChangedRefForQueue.current();
  }, [projectId, threadId, toast, onThreadChangedRefForQueue]);
  // A resume already waiting in the queue (so the banner says so instead of offering another).
  const scheduledResume = queue.find((q) => q.notBefore)?.notBefore ?? null;

  // --- Undo a turn, and redo ---
  // Undo puts the project's files back to before the turn and hides its
  // messages (src/lib/agent/checkpoints/rewind.ts). It changes files for
  // every chat in the project, so it waits until no agent is running.
  const [undoingTurnId, setUndoingTurnId] = useState<string | null>(null);
  const [redoing, setRedoing] = useState(false);
  const undoTurn = useCallback(async (turnId: string, laterTurns: number) => {
    const scope = laterTurns === 0
      ? 'Undo this turn?'
      : `Rewind to before this turn? The ${laterTurns} turn${laterTurns === 1 ? '' : 's'} after it will be undone too.`;
    const confirmed = window.confirm(
      `${scope}\n\nThe project's files go back to how they were before it, including edits you made yourself since then. You can redo this until you send another message.`,
    );
    if (!confirmed) return;
    setUndoingTurnId(turnId);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/rewind`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ turnId }) },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string; prompt?: { text?: string } };
      if (!res.ok) {
        toast({ title: 'Could not undo the turn', description: data.error });
        return;
      }
      setAgentError(null);
      setShowCompletionWarning(false);
      await reloadMessages();
      // The undone prompt goes back in the composer, ready to edit and resend.
      if (data.prompt?.text && !data.prompt.text.trimStart().startsWith('[system-note]')) {
        setInput((current) => current || data.prompt!.text!);
      }
      window.dispatchEvent(new CustomEvent('agent-turn-finished', { detail: { projectId } }));
    } catch {
      toast({ title: 'Could not undo the turn' });
    } finally {
      setUndoingTurnId(null);
      onThreadChangedRefForQueue.current();
    }
  }, [projectId, threadId, toast, reloadMessages, onThreadChangedRefForQueue]);

  const redoUndo = useCallback(async () => {
    setRedoing(true);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}/rewind/redo`,
        { method: 'POST' },
      );
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast({ title: 'Could not redo', description: data.error });
        return;
      }
      await reloadMessages();
      window.dispatchEvent(new CustomEvent('agent-turn-finished', { detail: { projectId } }));
    } catch {
      toast({ title: 'Could not redo' });
    } finally {
      setRedoing(false);
      onThreadChangedRefForQueue.current();
    }
  }, [projectId, threadId, toast, reloadMessages, onThreadChangedRefForQueue]);

  // Someone else undid or redid a turn: the saved transcript changed.
  const undoSeenRef = useRef<string | null>(undo?.undoId ?? null);
  useEffect(() => {
    const current = undo?.undoId ?? null;
    if (current === undoSeenRef.current) return;
    undoSeenRef.current = current;
    if (!initialized || isBusyRef.current || undoingTurnId || redoing) return;
    void reloadMessages();
  }, [undo?.undoId, initialized, undoingTurnId, redoing, reloadMessages]);

  const undoDisabledReason = isAgentWorking || liveTurnId
    ? 'Wait for the agent to finish, or stop it, before undoing.'
    : null;

  // Deletes this chat's messages and starts a fresh segment.
  const clearChat = async () => {
    const confirmed = window.confirm('Clear this chat? This permanently deletes its messages. Your other chats are not affected.');
    if (!confirmed) return;
    try {
      const r = await fetch(`/api/chat?projectId=${encodeURIComponent(projectId)}&threadId=${encodeURIComponent(threadId)}`, { method: 'DELETE' });
      const data = await r.json().catch(() => ({} as { currentSegmentId?: string }));
      if (typeof data.currentSegmentId === 'string') setCurrentSegmentId(data.currentSegmentId);
      savedIdsRef.current.clear();
      segmentByMessageIdRef.current.clear();
      lastAssistantSavedRef.current = null;
      setMessages([]);
      setHasAgentResponded(false);
      setTokenEstimate(0);
      setClaudeCodeUsage(null);
      setIsCompacting(false);
      onThreadChanged();
      // Wipe browser-log ring buffer — new segment, fresh slate.
      fetch(`/api/projects/${encodeURIComponent(projectId)}/browser-log`, { method: 'DELETE' }).catch(() => {});
      // Clean up any pending image attachments
      images.clearImages();
      setAgentError(null);
      setShowCompletionWarning(false);
    } catch (err) {
      console.error('Failed to reset chat:', err);
    }
  };

  return (
    <div className={cn('flex h-full flex-col text-sm bg-surface text-fg p-2.5', className)}>
      <ThreadHeader
        projectName={projectName}
        viewerIds={viewerIds}
        people={people}
        threadsAttention={threadsAttention}
        onOpenThreads={onOpenThreads}
        onNewChat={onNewChat}
        onOpenSettings={() => setShowSettings(true)}
        onClearChat={() => void clearChat()}
      />

      {/* The backend banner appears only when something needs attention
          (missing credentials, a plan that can't run this model). When all is
          well, the same explanation sits behind the usage figure in the
          composer footer, so it is not said three times. */}
      {!derivedBackend.runnable && (
        <div className="border-b border-border py-2.5 empty:hidden">
          <BackendChip
            backend={agentBackend}
            reason={derivedBackend.reason}
            runnable={derivedBackend.runnable}
          />
        </div>
      )}

      {/* Messages — v6 parts-based rendering. Segments from prior agents
          stay visible but visually de-emphasized; a divider marks the boundary. */}
      <div
        ref={scrollRef}
        // A short fade under the header, so a line scrolled half out of view is never cut off hard.
        className="modern-scrollbar min-w-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden px-1.5 py-3 [mask-image:linear-gradient(to_bottom,transparent_0,black_18px)]"
      >
        <MessageTimeline
          messages={messages}
          projectId={projectId}
          currentSegmentId={currentSegmentId}
          segmentOf={(id) => segmentByMessageIdRef.current.get(id)}
          me={me}
          people={people}
          busy={isAgentWorking || Boolean(liveTurnId)}
          progress={progress}
          onOpenImage={setLightboxSrc}
          undo={{ undoingTurnId, disabledReason: undoDisabledReason, onUndo: (turnId, later) => void undoTurn(turnId, later) }}
        />

        {/* One lane for everything that needs attention about this chat. */}
        {undo && !isAgentWorking && (
          <Banner
            tone="info"
            title={
              undo.userId === me || !people[undo.userId]
                ? 'Turn undone. The project\'s files are back to how they were before it.'
                : `${people[undo.userId].name} undid a turn. The project\'s files are back to how they were before it.`
            }
            actions={
              <BannerAction onClick={() => void redoUndo()} disabled={redoing || Boolean(undoDisabledReason)} title={undoDisabledReason ?? undefined}>
                {redoing ? 'Redoing…' : 'Redo'}
              </BannerAction>
            }
          >
            {undo.promptText && !undo.promptText.trimStart().startsWith('[system-note]')
              ? `“${undo.promptText.length > 90 ? `${undo.promptText.slice(0, 90)}…` : undo.promptText}”`
              : null}
          </Banner>
        )}

        {shownFailure && (
          <FailureBanner
            failure={shownFailure}
            resumeAt={scheduledResume}
            onRetry={retryLastMessage}
            onResumeAtReset={(resetAt) => void resumeAtReset(resetAt)}
            onNewChat={onNewChat}
            onOpenSettings={() => setShowSettings(true)}
            onDismiss={() => {
              setAgentError(null);
              if (tailFailure) setDismissedFailure(tailFailure.id);
            }}
          />
        )}

        {showCompletionWarning && !isAgentWorking && !shownFailure && (
          <Banner
            tone="warning"
            title="The agent may have stopped early."
            actions={<BannerAction onClick={handleReprompt}>Ask it to continue</BannerAction>}
            onDismiss={() => setShowCompletionWarning(false)}
          />
        )}

        {isAgentWorking && <StatusLine status={agentStatus} preStreamPhase={preStreamPhase} />}
      </div>

      {/* Compound input card */}
      <form
        onSubmit={(e) => { void onFormSubmit(e); }}
        className="group relative mt-2 flex flex-col rounded-xl border border-border bg-bg shadow-sm transition-[border-color,box-shadow] duration-150 focus-within:border-border-strong focus-within:shadow-md"
      >
        {/* Inset top — Live Actions */}
        {actions.length > 0 && (
          <div className="border-b border-border">
            <LiveActions
              actions={actions}
              onClear={() => setActions([])}
              className="border-0 bg-transparent rounded-none"
            />
          </div>
        )}

        {/* Inset top — this thread's queue (shared by all members) */}
        <QueueList
          queue={queue}
          steers={pendingSteers}
          people={people}
          me={me}
          canSendNow={canSteer}
          onRemove={(id) => void removeQueued(id)}
          onSendNow={(item) => void sendQueuedNow(item)}
        />

        {/* Textarea */}
        <div data-state="closed" style={{ cursor: 'text' }} className="px-3 pt-2.5">
          <div className="relative flex flex-1 items-center">
            <textarea
              className="m-1 flex max-h-[200px] w-full flex-1 resize-none rounded-md bg-transparent p-0 text-[16px] leading-snug outline-none placeholder:text-subtle placeholder-shown:text-ellipsis placeholder-shown:whitespace-nowrap focus:bg-transparent disabled:cursor-not-allowed disabled:opacity-50 md:text-[15px]"
              id="chatinput"
              placeholder={isAgentWorking ? 'Type to queue a message...' : placeholder}
              maxLength={50000}
              style={{ minHeight: 40, height: 40 }}
              value={input}
              onChange={handleInputChange}
            />
          </div>
        </div>

        <ImageStrip images={pendingImages} onRemove={images.removeImage} />

        {/* Buttons row */}
        <div className="flex items-center gap-1 px-3 pb-2.5">
          <input
            ref={images.fileInputRef}
            id="file-upload"
            className="hidden"
            accept="image/jpeg,.jpg,.jpeg,image/png,.png,image/webp,.webp"
            multiple
            tabIndex={-1}
            type="file"
            onChange={images.handleFileSelect}
          />

          {/* Attach image button */}
          {supportsImages && (
            <button
              type="button"
              onClick={() => images.fileInputRef.current?.click()}
              className="flex size-11 items-center justify-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg md:size-7"
              title="Attach image"
              aria-label="Attach image"
            >
              <ImagePlus size={16} />
            </button>
          )}

          {/* Simulator screenshot button — swift projects only. Grabs the live
              simulator frame and attaches it like an upload. Grayed out when
              the simulator isn't running. */}
          {isSwift && supportsImages && (
            <button
              type="button"
              onClick={images.captureSimShot}
              disabled={!images.simShotAvailable || images.capturingSimShot}
              className="flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-elevated hover:text-fg disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-muted"
              title={images.simShotAvailable ? 'Attach a screenshot of the simulator' : 'Start the simulator to attach a screenshot'}
              aria-label="Attach simulator screenshot"
            >
              {images.capturingSimShot ? <Loader2 size={16} className="animate-spin" /> : <Smartphone size={16} />}
            </button>
          )}

          <div className="ml-auto flex min-w-0 items-center gap-1.5">
            {/* Model selector — lives in the prompt box beside Send, with the
                agent-backend glyph fused in. Opens upward/right-aligned since
                the composer sits at the bottom of the panel. */}
            <ModelSelector
              className="min-w-0"
              value={model}
              hackathon={
                hackathonOn && hackathonState.hackathon
                  ? {
                      name: hackathonState.hackathon.name,
                      models: hackathonState.models,
                      selectedId: hackathonEntry?.id ?? null,
                      exclusive: !hackathonState.hackathon.allowPersonalModels,
                      onSelect: async (entryId) => {
                        try {
                          const res = await fetch(
                            `/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`,
                            {
                              method: 'PATCH',
                              headers: { 'Content-Type': 'application/json' },
                              body: JSON.stringify({ hackathonModel: entryId }),
                            },
                          );
                          if (res.ok) {
                            setHackathonModel(entryId);
                            onThreadChanged();
                          } else toast({ title: 'Failed to change model' });
                        } catch {
                          toast({ title: 'Failed to change model' });
                        }
                      },
                    }
                  : null
              }
              onChange={async (next) => {
                // The model belongs to THIS thread only.
                const patchModel = () =>
                  fetch(`/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(threadId)}`, {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ model: next }),
                  });
                try {
                  let res = await patchModel();
                  if (res.status === 429) {
                    // Rate-limited (e.g. bursty background traffic) — this is
                    // transient, so say so and retry once after Retry-After
                    // instead of a dead-end "failed".
                    const retryAfter = Math.min(
                      Math.max(Number(res.headers.get('Retry-After')) || 5, 1),
                      30,
                    );
                    toast({
                      title: 'Too many requests',
                      description: `Retrying in ${retryAfter}s…`,
                    });
                    await new Promise((r) => setTimeout(r, retryAfter * 1000));
                    res = await patchModel();
                  }
                  if (res.ok) {
                    setModel(next);
                    // One of the user's own models replaces a hackathon pick.
                    setHackathonModel(null);
                    onThreadChanged();
                  } else toast({ title: 'Failed to change model' });
                } catch {
                  toast({ title: 'Failed to change model' });
                }
              }}
              providerAccess={providerAccess}
              userTier={userTier}
              onTierLocked={setLimitPayload}
              size="sm"
              variant="composer"
              openDirection="up"
              align="end"
              leading={<BackendGlyphInfo backend={agentBackend} tooltipPlacement="above-end" />}
            />
            <div className="flex items-center gap-1">
              {(isAgentWorking || liveTurnId) && input.trim() && canSteer && pendingImages.length === 0 && (
                /* Send into the running turn: the agent reads it at its next step. */
                <button
                  id="chatinput-send-now-button"
                  type="button"
                  onClick={() => void submitMessage('steer')}
                  className="flex size-11 items-center justify-center rounded-full border border-border text-fg transition-colors hover:bg-elevated md:size-7"
                  title="Send now — the agent reads it at its next step, without waiting for the turn to end"
                  aria-label="Send now"
                >
                  <Zap size={13} />
                </button>
              )}
              {(isAgentWorking || liveTurnId) && input.trim() ? (
                /* Queue button: shown when agent is working AND user has typed something */
                <button
                  id="chatinput-queue-button"
                  type="submit"
                  className="flex size-11 items-center justify-center rounded-full bg-fg bg-linear-to-b from-white/[0.09] to-white/0 inset-shadow-bevel-ink text-bg md:size-7 transition-opacity duration-150 ease-out hover:opacity-85"
                  title="Queue — it starts when the agent finishes this turn"
                  aria-label="Queue message"
                >
                  <ListPlus size={16} />
                </button>
              ) : isAgentWorking ? (
                /* Stop button: shown when agent is working and no text entered */
                <button
                  id="chatinput-stop-button"
                  type="button"
                  className={cn(
                    'flex size-11 items-center justify-center rounded-full bg-fg bg-linear-to-b from-white/[0.09] to-white/0 inset-shadow-bevel-ink text-bg md:size-7 transition-opacity duration-150 ease-out hover:opacity-85'
                  )}
                  onClick={() => {
                    // Explicit user stop — auto-continue must not undo it.
                    userStoppedRef.current = true;
                    stop();
                    if (toolAbortRef.current) {
                      toolAbortRef.current.abort();
                    }
                    setIsBusy(false);
                    if (busyDebounceRef.current) {
                      clearTimeout(busyDebounceRef.current);
                      busyDebounceRef.current = null;
                    }
                    setShowCompletionWarning(false);
                    // Both in-sandbox agents run DETACHED in the sandbox —
                    // aborting the client stream alone leaves them working.
                    // Kill for real via the shared stop route (the bridges'
                    // SIGTERM handlers stop their subprocesses cleanly:
                    // Claude Code interrupts claude, OpenCode aborts the
                    // session and nukes its server process group).
                    if (agentBackendRef.current === 'claude-code' || agentBackendRef.current === 'opencode' || agentBackendRef.current === 'codex') {
                      fetch('/api/agent/claude-code/stop', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        // Stop also clears the thread's queue — otherwise the
                        // next queued message would start right away.
                        body: JSON.stringify({ projectId, threadId, clearQueue: true }),
                      })
                        .then(() => onThreadChanged())
                        .catch(() => {});
                    }
                    // Signal workspace to dismiss any pending tool-driven modals
                    // (e.g. OAuthProviderModal from setupOAuthProvider) and tell
                    // the server-side polling loops to terminate early.
                    window.dispatchEvent(new CustomEvent('agent-user-stopped'));
                  }}
                  title="Stop"
                  aria-label="Stop"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              ) : (
                <button
                  id="chatinput-send-message-button"
                  type="submit"
                  className={cn(
                    'flex size-11 items-center justify-center rounded-full bg-fg bg-linear-to-b from-white/[0.09] to-white/0 inset-shadow-bevel-ink text-bg md:size-7 transition-opacity duration-150 ease-out hover:opacity-85',
                    !input.trim() && pendingImages.length === 0 ? 'opacity-30 disabled:cursor-not-allowed' : ''
                  )}
                  disabled={!input.trim() && pendingImages.length === 0}
                  title="Send"
                  aria-label="Send"
                >
                  <ArrowUp size={20} />
                </button>
              )}
            </div>
          </div>
        </div>

        <UsageFooter
          contextTokens={displayedTokens}
          maxTokens={maxTokens}
          compacting={isCompacting}
          claudePlan={usesClaudePlan ? claudePlanUsage : null}
          // A hackathon model spends none of the user's credits.
          creditPct={hackathonEntry ? null : creditPct}
        />
      </form>

      {/* Portals render to document.body — skip during SSR. */}
      {typeof document !== 'undefined' && createPortal(
        <SettingsModal open={showSettings} onClose={() => setShowSettings(false)} workspaceContext />,
        document.body
      )}

      {typeof document !== 'undefined' && lightboxSrc && createPortal(
        <ImageLightbox src={lightboxSrc} onClose={() => setLightboxSrc(null)} />,
        document.body
      )}

      {typeof document !== 'undefined' && limitPayload && createPortal(
        <LimitModal payload={limitPayload} onClose={() => setLimitPayload(null)} />,
        document.body
      )}

    </div>
  );
}

// ============================================================================
// AgentPanel — the thread list + one mounted thread view
// ============================================================================
const STORED_THREAD_KEY = (projectId: string) => `botflow:agent-thread:${projectId}`;

function readStoredThread(projectId: string): string | null {
  try {
    return localStorage.getItem(STORED_THREAD_KEY(projectId));
  } catch {
    return null;
  }
}

function storeThread(projectId: string, threadId: string) {
  try {
    localStorage.setItem(STORED_THREAD_KEY(projectId), threadId);
  } catch {
    /* private mode / blocked storage — selection just isn't remembered */
  }
}

export function AgentPanel({ className, projectId, initialPrompt, platform = 'web' }: Props) {
  const { toast } = useToast();
  const [currentThreadId, setCurrentThreadId] = useState<string | null>(null);
  const { threads, viewers, people, me, queue, undo, error, refresh, refreshSoon, create, update, remove } = useThreads(
    projectId,
    currentThreadId,
  );
  const [sheetOpen, setSheetOpen] = useState(false);
  // The landing-page prompt belongs to the thread the panel first opens on.
  const initialPromptThreadRef = useRef<string | null>(null);
  const creatingRef = useRef(false);

  const selectThread = useCallback(
    (threadId: string) => {
      setCurrentThreadId(threadId);
      storeThread(projectId, threadId);
      setSheetOpen(false);
    },
    [projectId],
  );

  // Pick the thread to show once the list loads: the remembered one if it's
  // still open, else the most recently active, else a brand-new thread.
  useEffect(() => {
    if (!threads) return;
    const open = threads.filter((t) => !t.archived);
    if (currentThreadId && open.some((t) => t.id === currentThreadId)) return;
    if (currentThreadId && threads.some((t) => t.id === currentThreadId)) {
      // The current thread was archived (here or by a collaborator) — keep
      // showing it; the user moves on when they pick another.
      return;
    }
    const stored = readStoredThread(projectId);
    const pick = (stored && open.find((t) => t.id === stored)) || open[0];
    if (pick) {
      if (!initialPromptThreadRef.current) initialPromptThreadRef.current = pick.id;
      setCurrentThreadId(pick.id);
      return;
    }
    if (creatingRef.current) return;
    creatingRef.current = true;
    void create().then((t) => {
      creatingRef.current = false;
      if (!t) return;
      if (!initialPromptThreadRef.current) initialPromptThreadRef.current = t.id;
      selectThread(t.id);
    });
  }, [threads, currentThreadId, projectId, create, selectThread]);

  const currentThread = useMemo(
    () => threads?.find((t) => t.id === currentThreadId) ?? null,
    [threads, currentThreadId],
  );

  const handleNewChat = useCallback(async () => {
    // Reuse an untouched thread instead of piling up empty ones.
    if (currentThread && isBlankThread(currentThread)) {
      setSheetOpen(false);
      return;
    }
    const t = await create(currentThread?.model, currentThread?.hackathonModel);
    if (t) selectThread(t.id);
    else toast({ title: 'Could not start a new chat' });
  }, [currentThread, create, selectThread, toast]);

  const handleDelete = useCallback(
    async (threadId: string) => {
      const target = threads?.find((t) => t.id === threadId);
      const name = target?.title ?? 'this chat';
      if (!window.confirm(`Delete “${name}”? Its messages are permanently removed and a running agent is stopped.`)) return;
      const result = await remove(threadId);
      if (!result.ok) {
        toast({ title: 'Could not delete chat', description: result.error });
        return;
      }
      if (threadId === currentThreadId) {
        setCurrentThreadId(null); // the picker effect selects the next one
      }
    },
    [threads, remove, currentThreadId, toast],
  );

  const handleArchive = useCallback(
    async (threadId: string, archived: boolean) => {
      const ok = await update(threadId, { archived });
      if (!ok) toast({ title: archived ? 'Could not archive chat' : 'Could not unarchive chat' });
    },
    [update, toast],
  );

  const attention = useMemo(
    () => threadAttention((threads ?? []).filter((t) => t.id !== currentThreadId)),
    [threads, currentThreadId],
  );
  useBackgroundThreadAlerts(threads, currentThreadId);

  // --- Late modal completions → tell the agent that asked ---
  // When the user finishes a tool-opened modal (OAuth credentials, env var,
  // Stripe) AFTER the agent stopped waiting for it, the workspace fires this
  // event (the completion route reports agentWaiting=false). The note goes to
  // the chat whose agent asked, through its server-side queue: it starts now
  // if that agent is idle, or right after its current turn.
  const currentThreadIdRef = useRef(currentThreadId);
  const currentRoutingRef = useRef<{ threadId: string; reason: string } | null>(null);
  currentThreadIdRef.current = currentThreadId;
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{
        projectId: string;
        kind: 'oauth-provider' | 'env-var' | 'stripe-connect' | 'revenuecat';
        subject: string;
        threadId?: string | null;
      }>).detail;
      if (!detail || detail.projectId !== projectId) return;
      const target = detail.threadId ?? currentThreadIdRef.current;
      if (!target) return;
      let note: string;
      switch (detail.kind) {
        case 'oauth-provider':
          note =
            `[system-note] The user just saved ${detail.subject} OAuth credentials in the workspace modal — it was still pending from earlier and was never dismissed. ` +
            'Finish the wiring now: call the setup_oauth_provider / setupOAuthProvider tool again — with credentials saved it returns INSTANTLY with the exact registration snippet (including any required profile() mapping). ' +
            'Register the provider in convex/auth.ts exactly as that snippet shows (keep existing providers), run the Convex deploy, complete the snippet\'s remaining platform steps (web: the sign-in button; Swift: none — the hosted page updates automatically), then ask the user for one test sign-in and check the Convex logs for auth errors before reporting success.';
          break;
        case 'env-var':
          note =
            `[system-note] The user just entered the ${detail.subject} environment variable in the workspace modal — it was still pending from earlier and was never dismissed. ` +
            'Continue the work that needed it (the value is stored server-side; never ask to see it).';
          break;
        case 'stripe-connect':
          note =
            '[system-note] The user just connected their Stripe account — the earlier connect request completed. ' +
            'Call initialize_stripe_payments again to finish setup (it will return already-connected with next steps).';
          break;
        case 'revenuecat':
          // subject: 'connected' (the user finished the Payments tab after the
          // agent asked for payments) or 'finish-setup' (the user pressed
          // "Ask the agent to finish" in the Payments tab).
          note =
            (detail.subject === 'connected'
              ? '[system-note] The user just connected RevenueCat in the Payments tab. '
              : '[system-note] The user asked, from the Payments tab, for in-app purchase setup to be finished. ') +
            'Finish it now, following the in-app purchases section of your instructions: call initialize_revenuecat_payments ' +
            '(it confirms the connection and refreshes the project files), then get_revenuecat_products, and make the catalog ' +
            'match what this app sells: create what is missing with create_revenuecat_product and take paywall slots the user ' +
            'did not ask for off with remove_revenuecat_package (if nothing in the app or the conversation says what to sell, ' +
            'ask the user first). Make sure the app has the RevenueCat SDK, a paywall and entitlement checks that use the ' +
            'identifiers from the catalog, run convex_deploy so the purchase receiver is live, start the simulator, and tell ' +
            'the user how to try a test purchase.';
          break;
      }
      fetch(`/api/projects/${encodeURIComponent(projectId)}/threads/${encodeURIComponent(target)}/queue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: { id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text: note }] },
          routingReason:
            currentRoutingRef.current?.threadId === target ? currentRoutingRef.current.reason : undefined,
        }),
      })
        .then(() => refresh())
        .catch((err) => console.error('Failed to deliver the modal-completion note:', err));
    };
    window.addEventListener('agent-modal-completed', handler);
    return () => window.removeEventListener('agent-modal-completed', handler);
  }, [projectId, refresh]);

  return (
    <div className={cn('relative flex h-full flex-col', className)}>
      {currentThreadId ? (
        <AgentThreadPanel
          key={currentThreadId}
          className="h-full"
          projectId={projectId}
          platform={platform}
          initialPrompt={currentThreadId === initialPromptThreadRef.current ? initialPrompt : undefined}
          threadId={currentThreadId}
          initialModel={currentThread?.model}
          initialHackathonModel={currentThread?.hackathonModel}
          onOpenThreads={() => setSheetOpen(true)}
          onNewChat={() => void handleNewChat()}
          threadsAttention={attention}
          // The panel calls this right after it did something (sent, queued,
          // stopped, undid), so follow up quickly.
          onThreadChanged={() => void refreshSoon()}
          liveTurnId={currentThread?.liveTurnId ?? null}
          liveBackend={currentThread?.liveBackend ?? null}
          liveTurnUserId={currentThread?.liveTurnUserId ?? null}
          undo={undo}
          lastTurnEndedAt={currentThread?.lastTurnEndedAt ?? null}
          queue={queue}
          people={people}
          me={me}
          viewerIds={(viewers[currentThreadId] ?? []).filter((id) => id !== me)}
          routingReasonOut={currentRoutingRef}
        />
      ) : (
        <div className="flex h-full items-center justify-center bg-surface text-xs text-muted">
          {error ? (
            <button type="button" onClick={() => void refresh()} className="underline hover:text-fg">
              {error} Retry
            </button>
          ) : (
            <Loader2 size={16} className="animate-spin" />
          )}
        </div>
      )}
      <ThreadsSheet
        open={sheetOpen}
        onClose={() => setSheetOpen(false)}
        threads={threads}
        viewers={viewers}
        people={people}
        me={me}
        error={error}
        currentThreadId={currentThreadId}
        onSelect={selectThread}
        onNewChat={() => void handleNewChat()}
        onRename={(id, title) => update(id, { title })}
        onArchive={(id, archived) => void handleArchive(id, archived)}
        onDelete={(id) => void handleDelete(id)}
      />
    </div>
  );
}
