/**
 * Why an agent turn failed, as structured data.
 *
 * Each agent reports failures in its own protocol: Claude Code through result
 * messages, `api_retry` notices and rate-limit events; OpenCode through
 * `session.error` and `session.status`. The translators classify them here,
 * from those signals, so the panel can offer the right action (wait for a
 * reset, reconnect, compact) without parsing error text.
 *
 * Pure: no I/O, safe in the browser.
 */
import type { AgentErrorType } from "./errors";

export type FailureClass =
  /** A subscription or plan allowance ran out; it comes back at `resetAt`. */
  | "usage_limit"
  /** Botflow credits ran out. */
  | "credits"
  /** Too many requests for a moment; retrying soon works. */
  | "rate_limit"
  | "auth"
  | "context_overflow"
  /** The model provider is down or overloaded. */
  | "provider_unavailable"
  | "provider_error"
  | "network"
  /** The agent process itself broke. */
  | "agent_error"
  /** Stopped on purpose (the Stop button, or a newer turn). Not shown as an error. */
  | "stopped";

export interface AgentFailure {
  class: FailureClass;
  /** One or two plain sentences for the person reading the chat. */
  message: string;
  /** Stable machine code, e.g. `api_error_429`, `five_hour`. */
  code?: string;
  /** Whether sending the same message again can work. */
  retryable: boolean;
  /** ISO time the allowance resets, when the agent said. */
  resetAt?: string;
  /** The agent's own error text, for the "details" disclosure. */
  details?: string;
}

/** The agent is retrying a failed model request by itself. */
export interface AgentRetry {
  attempt: number;
  maxAttempts: number | null;
  delayMs: number | null;
  /** Short reason: "rate limited", "overloaded", "connection lost". */
  reason: string;
}

/** Who is paying for the turn, which decides the wording of a limit. */
export type BillingMode = "claude-plan" | "chatgpt-plan" | "api-key" | "credits" | "hackathon";

export interface FailureContext {
  /** "Anthropic", "OpenAI", "Google"… */
  provider?: string;
  billing?: BillingMode;
}

const MAX_DETAILS = 1_500;

function details(text: string | undefined): { details?: string } {
  const trimmed = text?.trim();
  return trimmed ? { details: trimmed.slice(0, MAX_DETAILS) } : {};
}

function providerName(ctx: FailureContext | undefined): string {
  if (ctx?.billing === "claude-plan") return "Claude";
  if (ctx?.billing === "chatgpt-plan") return "ChatGPT";
  return ctx?.provider || "The model provider";
}

/* ------------------------------ messages -------------------------------- */

const STOPPED_PREFIX = "Turn stopped";
const CREDITS_MARK = /Botflow credits exhausted/i;

/**
 * The LLM proxy starts every refusal of a hackathon model with this (model
 * switched off, hackathon paused or over, budget used up). Its sentence is
 * already written for the contestant, so it is shown as is, whatever HTTP
 * status carried it.
 */
export const HACKATHON_ERROR_MARK = "Hackathon: ";
// Up to the end of the JSON string it travels in (messages hold no quotes or backslashes).
const HACKATHON_ERROR = /Hackathon: ([^"\\\n]+)/;

export function hackathonErrorText(message: string): string {
  return `${HACKATHON_ERROR_MARK}${message}`;
}

function hackathonFailure(raw: string): AgentFailure | null {
  const match = HACKATHON_ERROR.exec(raw);
  if (!match) return null;
  return {
    class: "provider_error",
    message: match[1].trim().slice(0, 300),
    code: "hackathon",
    retryable: true,
  };
}
const OUTAGE =
  /upstream connect error|disconnect\/reset before headers|service unavailable|bad gateway|gateway time-?out|\b50[234]\b|\b529\b|\boverloaded\b|temporarily unavailable/i;
const CONTEXT_OVERFLOW =
  /prompt is too long|context length|context_length|maximum context|context window|too many tokens|input is too long|request too large|413\b/i;
const AUTH = /\b401\b|\b403\b|unauthorized|invalid api key|invalid_api_key|authentication|permission denied|oauth token|token (has )?expired/i;
const RATE_LIMIT = /\b429\b|rate.?limit|too many requests/i;
const NETWORK = /econnrefused|econnreset|etimedout|enotfound|fetch failed|socket hang up|network error|connection (error|lost|reset)/i;

function limitFailure(ctx: FailureContext | undefined, opts: { window?: string; resetAt?: string; raw?: string }): AgentFailure {
  const billing = ctx?.billing;
  const window =
    opts.window === "five_hour"
      ? "5-hour "
      : opts.window?.startsWith("seven_day")
        ? "weekly "
        : "";
  let message: string;
  if (billing === "claude-plan") {
    message = `Your Claude plan has reached its ${window}usage limit. Wait for it to reset, or switch to a model that runs on Botflow credits.`;
  } else if (billing === "chatgpt-plan") {
    message = "Your ChatGPT plan has reached its usage limit. Wait for it to reset, or switch to a model that runs on Botflow credits.";
  } else if (billing === "hackathon") {
    message = "This hackathon model has reached a usage limit. Pick another model, or try again in a few minutes.";
  } else if (billing === "api-key") {
    message = `Your ${providerName(ctx)} API key has reached its usage limit. Check the account's billing, or switch models.`;
  } else {
    message = `${providerName(ctx)} has reached a usage limit for this model. Try again later, or switch models.`;
  }
  return {
    class: "usage_limit",
    message,
    ...(opts.window ? { code: opts.window } : {}),
    retryable: true,
    ...(opts.resetAt ? { resetAt: opts.resetAt } : {}),
    ...details(opts.raw),
  };
}

function creditsFailure(raw: string): AgentFailure {
  return {
    class: "credits",
    message: raw.replace(/^.*?(Botflow credits exhausted)/i, "$1").split("\n")[0].slice(0, 300),
    code: "credits_exhausted",
    retryable: false,
    ...details(raw),
  };
}

/**
 * Classify raw error text. Used for bridge crashes and as the last resort
 * when an agent gives no structured signal.
 */
export function failureFromText(raw: string, ctx?: FailureContext, status?: number | null): AgentFailure {
  const text = raw.trim();
  const name = providerName(ctx);
  if (text.startsWith(STOPPED_PREFIX)) {
    return { class: "stopped", message: "Stopped.", retryable: true };
  }
  const hackathon = hackathonFailure(text);
  if (hackathon) return hackathon;
  if (status === 402 || CREDITS_MARK.test(text)) return creditsFailure(text);
  if (status === 429 || (status == null && RATE_LIMIT.test(text))) {
    return {
      class: "rate_limit",
      message: `${name} is limiting requests right now. Try again in a moment.`,
      code: "api_error_429",
      retryable: true,
      ...details(text),
    };
  }
  if (status === 401 || status === 403 || (status == null && AUTH.test(text))) {
    return {
      class: "auth",
      message:
        ctx?.billing === "claude-plan" || ctx?.billing === "chatgpt-plan"
          ? `${name} rejected your sign-in. Reconnect it in Settings → Connections, then send again.`
          : ctx?.billing === "hackathon"
            ? "This hackathon model isn't accepting requests right now. Pick another model, or tell the organizer."
            : `${name} rejected the credentials for this model. Check them in Settings → Connections.`,
      ...(status ? { code: `api_error_${status}` } : {}),
      retryable: false,
      ...details(text),
    };
  }
  if (status === 413 || CONTEXT_OVERFLOW.test(text)) {
    return {
      class: "context_overflow",
      message: "This conversation is too long for the model. Start a new chat to continue.",
      code: "context_overflow",
      retryable: false,
      ...details(text),
    };
  }
  if ((status != null && status >= 500) || (status == null && OUTAGE.test(text))) {
    return {
      class: "provider_unavailable",
      message: `${name} is temporarily unavailable. This is on their side, not your project. Try again in a moment.`,
      ...(status ? { code: `api_error_${status}` } : {}),
      retryable: true,
      ...details(text),
    };
  }
  if (status == null && NETWORK.test(text)) {
    return {
      class: "network",
      message: "The connection to the model provider dropped. Try again.",
      retryable: true,
      ...details(text),
    };
  }
  if (status != null) {
    return {
      class: "provider_error",
      message: `${name} returned an error (HTTP ${status}).`,
      code: `api_error_${status}`,
      retryable: status >= 500,
      ...details(text),
    };
  }
  // Nothing recognized it: the agent's own words are the best description.
  const firstLines = text.split("\n").slice(0, 3).join("\n").slice(0, 300);
  return {
    class: "agent_error",
    message: firstLines || "The agent stopped unexpectedly.",
    retryable: true,
    ...(text.length > firstLines.length ? details(text) : {}),
  };
}

/* ------------------------------ Claude Code ------------------------------ */

/** The slice of `SDKRateLimitInfo` we read. */
export interface ClaudeRateLimitInfo {
  status?: string;
  /** Epoch seconds. */
  resetsAt?: number;
  rateLimitType?: string;
  overageStatus?: string;
  isUsingOverage?: boolean;
}

/** The slice of `SDKResultMessage` we read. */
export interface ClaudeResultMessage {
  subtype?: string;
  is_error?: boolean;
  result?: string;
  errors?: string[];
  api_error_status?: number | null;
  terminal_reason?: string;
}

function isoFromEpochSeconds(seconds: number | undefined): string | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return undefined;
  const ms = seconds * 1000;
  return ms < 8.64e15 ? new Date(ms).toISOString() : undefined;
}

/** A plan limit is in force: the last rate-limit event said "rejected". */
export function claudeLimitRejected(info: ClaudeRateLimitInfo | null | undefined): boolean {
  if (!info || info.status !== "rejected") return false;
  // Paid overage keeps the turn going past the plan's own window.
  return !(info.isUsingOverage && info.overageStatus !== "rejected");
}

/**
 * Classify a failed Claude Code result message. Returns null for a normal
 * end. `rateLimit` is the most recent rate-limit event of the turn.
 */
export function failureFromClaudeResult(
  result: ClaudeResultMessage,
  rateLimit: ClaudeRateLimitInfo | null | undefined,
  ctx?: FailureContext,
): AgentFailure | null {
  const failed = result.is_error === true || (result.subtype !== undefined && result.subtype !== "success");
  if (!failed) return null;
  const raw = (result.result ?? result.errors?.join("\n") ?? "").trim();
  const status = result.api_error_status ?? null;

  const hackathon = hackathonFailure(raw);
  if (hackathon) return hackathon;
  if (CREDITS_MARK.test(raw) || status === 402) return creditsFailure(raw);
  if (claudeLimitRejected(rateLimit) || result.terminal_reason === "blocking_limit") {
    return limitFailure(ctx, {
      window: rateLimit?.rateLimitType,
      resetAt: isoFromEpochSeconds(rateLimit?.resetsAt),
      raw,
    });
  }
  if (result.terminal_reason === "prompt_too_long") {
    return failureFromText(raw || "prompt is too long", ctx, 413);
  }
  if (result.subtype === "error_max_turns") {
    return {
      class: "agent_error",
      message: "The agent reached its step limit for one turn. Send a message to let it continue.",
      code: "max_turns",
      retryable: true,
      ...details(raw),
    };
  }
  if (result.terminal_reason === "aborted_streaming" || result.terminal_reason === "aborted_tools") {
    return { class: "stopped", message: "Stopped.", retryable: true };
  }
  return failureFromText(raw || "The agent ended the turn with an error.", ctx, status);
}

/** The slice of `SDKAPIRetryMessage` we read. */
export interface ClaudeApiRetryMessage {
  attempt?: number;
  max_retries?: number;
  retry_delay_ms?: number;
  error_status?: number | null;
  error?: string;
}

export function retryFromClaudeApiRetry(message: ClaudeApiRetryMessage): AgentRetry {
  const status = message.error_status ?? null;
  const reason =
    status === 429 || message.error === "rate_limit"
      ? "rate limited"
      : status === 529 || message.error === "overloaded"
        ? "the model is overloaded"
        : status === null
          ? "connection lost"
          : `server error ${status}`;
  return {
    attempt: Math.max(1, Math.trunc(message.attempt ?? 1)),
    maxAttempts: typeof message.max_retries === "number" ? Math.max(1, Math.trunc(message.max_retries)) : null,
    delayMs: typeof message.retry_delay_ms === "number" ? Math.max(0, Math.trunc(message.retry_delay_ms)) : null,
    reason,
  };
}

/* -------------------------------- OpenCode ------------------------------- */

/** What the OpenCode bridge forwards from a `session.error` event. */
export interface OpenCodeErrorInfo {
  name?: string;
  message?: string;
  statusCode?: number;
  isRetryable?: boolean;
  responseBody?: string;
}

export function failureFromOpenCodeError(error: OpenCodeErrorInfo, ctx?: FailureContext): AgentFailure {
  const raw = [error.message, error.responseBody].filter(Boolean).join("\n").trim() || error.name || "Unknown error";
  const name = error.name ?? "";
  const hackathon = hackathonFailure(raw);
  if (hackathon) return hackathon;
  if (name === "ContextOverflowError") return failureFromText(raw, ctx, 413);
  if (name === "ProviderAuthError") return failureFromText(raw, ctx, 401);
  if (name === "MessageOutputLengthError") {
    return {
      class: "provider_error",
      message: "The model's reply was cut off because it hit its output limit. Ask it to continue.",
      code: "output_length",
      retryable: true,
      ...details(raw),
    };
  }
  if (name === "ContentFilterError") {
    return {
      class: "provider_error",
      message: "The model provider's content filter blocked this reply. Rephrase the request and try again.",
      code: "content_filter",
      retryable: false,
      ...details(raw),
    };
  }
  const status = typeof error.statusCode === "number" ? error.statusCode : null;
  // A plan allowance (ChatGPT) answers 429 with a usage-limit body.
  if (status === 429 && /usage.?limit|usage_limit_reached|quota/i.test(raw)) {
    return limitFailure(ctx, { resetAt: resetFromBody(error.responseBody), raw });
  }
  return failureFromText(raw, ctx, status);
}

/** ChatGPT's usage-limit body carries `resets_at` (epoch seconds) or `resets_in_seconds`. */
function resetFromBody(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { error?: { resets_at?: number; resets_in_seconds?: number } };
    const at = parsed.error?.resets_at;
    if (typeof at === "number") return isoFromEpochSeconds(at);
    const within = parsed.error?.resets_in_seconds;
    if (typeof within === "number" && within > 0) return new Date(Date.now() + within * 1000).toISOString();
  } catch {
    /* not JSON */
  }
  return undefined;
}

/* --------------------------------- Codex --------------------------------- */

/** What the Codex bridge forwards from a failed turn (app-server TurnError). */
export interface CodexErrorInfo {
  message: string;
  /** Codex's error code: a string ("usageLimitExceeded") or an object
   *  ({ httpConnectionFailed: { httpStatusCode } }). */
  codexErrorInfo?: unknown;
  additionalDetails?: string;
  /** The plan's last rate-limit snapshot (account/rateLimits/updated). */
  rateLimits?: {
    primary?: { resetsAt?: number | null; usedPercent?: number } | null;
    secondary?: { resetsAt?: number | null; usedPercent?: number } | null;
  } | null;
}

const CODEX_STATUS: Record<string, number> = {
  rateLimitExceeded: 429,
  contextWindowExceeded: 413,
  unauthorized: 401,
  serverOverloaded: 529,
  internalServerError: 500,
  badRequest: 400,
  modelNotFound: 404,
};

/** Classify a failed Codex turn from its error code, not its text. */
export function failureFromCodexError(error: CodexErrorInfo, ctx?: FailureContext): AgentFailure {
  const raw = [error.message, error.additionalDetails].filter(Boolean).join("\n").trim() || "Unknown error";
  const code = error.codexErrorInfo;
  const hackathon = hackathonFailure(raw);
  if (hackathon) return hackathon;
  if (code === "usageLimitExceeded" || code === "sessionBudgetExceeded") {
    return limitFailure(ctx, { resetAt: codexResetAt(error.rateLimits), raw });
  }
  if (typeof code === "string" && CODEX_STATUS[code]) return failureFromText(raw, ctx, CODEX_STATUS[code]);
  if (code && typeof code === "object") {
    // { httpConnectionFailed | responseStreamConnectionFailed | ...: { httpStatusCode } }
    const inner = Object.values(code as Record<string, unknown>)[0] as { httpStatusCode?: unknown } | undefined;
    const status = typeof inner?.httpStatusCode === "number" ? inner.httpStatusCode : null;
    return failureFromText(raw, ctx, status);
  }
  return failureFromText(raw, ctx);
}

/** The latest reset among the windows that are full (epoch seconds → ISO). */
function codexResetAt(limits: CodexErrorInfo["rateLimits"]): string | undefined {
  const windows = [limits?.primary, limits?.secondary].filter(
    (w): w is { resetsAt?: number | null; usedPercent?: number } => Boolean(w && typeof w.resetsAt === "number"),
  );
  const full = windows.filter((w) => (w.usedPercent ?? 0) >= 100);
  const pick = (full.length > 0 ? full : windows).map((w) => w.resetsAt as number);
  return pick.length > 0 ? isoFromEpochSeconds(Math.max(...pick)) : undefined;
}

/** A Codex `error` notification that it will retry by itself. */
export function retryFromCodexError(error: { message?: string; codexErrorInfo?: unknown } | null | undefined): AgentRetry {
  const code = error?.codexErrorInfo;
  const reason =
    code === "rateLimitExceeded"
      ? "rate limited"
      : code === "serverOverloaded"
        ? "overloaded"
        : code && typeof code === "object"
          ? "connection lost"
          : "temporary error";
  return { attempt: 1, maxAttempts: null, delayMs: null, reason };
}

/** What the OpenCode bridge forwards from `session.status` type `retry`. */
export interface OpenCodeRetryStatus {
  attempt?: number;
  message?: string;
  /** Epoch ms of the next attempt. */
  next?: number;
}

export function retryFromOpenCodeStatus(status: OpenCodeRetryStatus, now = Date.now()): AgentRetry {
  const raw = (status.message ?? "").trim();
  const reason = RATE_LIMIT.test(raw)
    ? "rate limited"
    : OUTAGE.test(raw)
      ? "the model is overloaded"
      : raw
        ? raw.slice(0, 80)
        : "request failed";
  return {
    attempt: Math.max(1, Math.trunc(status.attempt ?? 1)),
    maxAttempts: null,
    delayMs: typeof status.next === "number" && status.next > now ? status.next - now : null,
    reason,
  };
}

/* --------------------------------- legacy -------------------------------- */

/** The older banner vocabulary, for callers that have not moved to classes. */
export function legacyErrorType(failure: AgentFailure): AgentErrorType {
  switch (failure.class) {
    case "usage_limit":
    case "credits":
      return "quota_exceeded";
    case "rate_limit":
      return "rate_limit";
    case "auth":
      return "auth";
    case "context_overflow":
      return "context_overflow";
    case "provider_unavailable":
      return "provider_unavailable";
    case "network":
      return "network";
    case "provider_error":
      return "provider_error";
    default:
      return "unknown";
  }
}
