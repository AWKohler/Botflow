/**
 * Codex (ChatGPT-plan) OAuth helpers — refresh + access-token resolution.
 *
 * Used by the LLM proxy (/api/internal/llm-proxy/codex), which adds the
 * user's ChatGPT access token to the Codex CLI's requests server-side: the
 * token never enters a sandbox.
 *
 * The client id is OpenAI's public Codex client.
 */
import { randomUUID } from "node:crypto";
import { REDIS_CONFIGURED, redis } from "@/lib/redis";
import {
  getUserCredentials,
  invalidateCredentialsCache,
  setUserCredentials,
} from "@/lib/user-credentials";

const CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const TOKEN_ENDPOINT = "https://auth.openai.com/oauth/token";

export interface CodexOAuthCreds {
  codexOAuthAccessToken: string | null;
  codexOAuthRefreshToken: string | null;
  codexOAuthExpiresAt: number | null;
}

/** A complete, usable Codex credential set — always written to the sandbox
 *  TOGETHER. Mixing a fresh access token with a pre-rotation refresh token
 *  (or a stale expiry) makes OpenCode "refresh" with a dead token → 401. */
export interface FreshCodexCreds {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch ms; null when the provider didn't say. */
  expiresAt: number | null;
}

type RefreshOutcome =
  | { kind: "refreshed"; creds: FreshCodexCreds }
  /** The user signed in again or disconnected meanwhile: nothing was saved. */
  | { kind: "superseded" }
  /** OpenAI refused this refresh token: expired, revoked, or already rotated. */
  | { kind: "rejected" }
  /** No verdict on the token (network error, 429, 5xx): it may still be good. */
  | { kind: "transient" };

/**
 * Refresh the user's Codex OAuth tokens using the stored refresh token. OpenAI
 * ROTATES the refresh token: the old one is dead after a successful call, so
 * the new set must reach the caller even if persisting it fails.
 */
async function refreshCodexOAuthToken(
  refreshToken: string,
  userId: string,
  generation: string | null | typeof UNKNOWN,
  stillLocked: () => Promise<boolean>,
): Promise<RefreshOutcome> {
  let refreshRes: Response;
  try {
    refreshRes = await fetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: CLIENT_ID,
      }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    console.error("Codex token refresh unreachable:", e);
    return { kind: "transient" };
  }

  if (!refreshRes.ok) {
    // The error code is safe to log and is what tells these failures apart
    // (refresh_token_reused vs refresh_token_expired vs ...).
    const body = (await refreshRes.json().catch(() => null)) as {
      error?: { code?: string } | string;
    } | null;
    const code = typeof body?.error === "string" ? body.error : body?.error?.code;
    console.error("Codex token refresh failed:", refreshRes.status, code ?? "unknown");
    return refreshRes.status === 429 || refreshRes.status >= 500
      ? { kind: "transient" }
      : { kind: "rejected" };
  }

  let refreshed: { access_token: string; refresh_token?: string; expires_in?: number };
  try {
    refreshed = await refreshRes.json();
  } catch (e) {
    console.error("Codex token refresh returned an unreadable body:", e);
    return { kind: "transient" };
  }

  const fresh: FreshCodexCreds = {
    accessToken: refreshed.access_token,
    refreshToken: refreshed.refresh_token ?? refreshToken,
    expiresAt: refreshed.expires_in
      ? Date.now() + refreshed.expires_in * 1000 - 5 * 60 * 1000
      : null,
  };
  // The old pair is dead from here on: the new one must not be lost. Keep a
  // short-lived copy first (read before any other refresh), then save it.
  if (await signInChanged(userId, generation)) return { kind: "superseded" };
  await keepRescued(userId, fresh);
  let saved = false;
  for (let attempt = 0; attempt < 3 && !saved; attempt++) {
    // Never save over a sign-in or a disconnect that happened meanwhile.
    if (await signInChanged(userId, generation)) {
      await dropRescuedLocked(userId, stillLocked);
      return { kind: "superseded" };
    }
    // Save only while still holding the lock (sign-in and disconnect need it):
    // otherwise leave the pair as the unsaved copy, for the next locked request.
    if (!(await stillLocked())) return { kind: "refreshed", creds: fresh };
    try {
      await setUserCredentials(userId, {
        codexOAuthAccessToken: fresh.accessToken,
        codexOAuthRefreshToken: fresh.refreshToken,
        codexOAuthExpiresAt: fresh.expiresAt,
      });
      saved = true;
    } catch (e) {
      console.error(`Codex token refresh could not be persisted (attempt ${attempt + 1}):`, e);
      if (attempt < 2) await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
    }
  }
  if (saved) await dropRescuedLocked(userId, stillLocked);
  return { kind: "refreshed", creds: fresh };
}

/**
 * Sign-in generation: bumped by every sign-in and disconnect before it
 * writes. A refresh notes it when it starts and saves nothing once it has
 * changed, so even a refresh that outlived its lock can't write an old
 * sign-in back over a newer one (or over a disconnect).
 */
const generationKey = (userId: string) => `codex-signin-gen:${userId}`;

const UNKNOWN = Symbol("unknown");

/** The generation, or UNKNOWN when Redis can't say (after a retry). */
async function signInGeneration(userId: string): Promise<string | null | typeof UNKNOWN> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const value = await redis.get<string | number>(generationKey(userId));
      return value === null || value === undefined ? null : String(value);
    } catch {
      /* try once more */
    }
  }
  return UNKNOWN;
}

/**
 * Did a sign-in or disconnect happen since `noted`? An unknown read counts as
 * "no": sign-in and disconnect only ever run under the refresh lock (which a
 * save holds), so the generation is a second line of defence, and dropping a
 * just-rotated pair on a Redis blip would cost the user their sign-in.
 */
async function signInChanged(userId: string, noted: string | null | typeof UNKNOWN): Promise<boolean> {
  const now = await signInGeneration(userId);
  if (now === UNKNOWN || noted === UNKNOWN) return false;
  return now !== noted;
}

/** A refreshed set that could not be saved yet (see refreshCodexOAuthToken).
 *  Kept as long as its refresh token can be used (until saved, or the user
 *  disconnects or signs in again). */
const rescueKey = (userId: string) => `codex-rotated:${userId}`;

/** Drop the unsaved copy, only while surely holding the lock (otherwise it
 *  may already be another refresh's only copy of a newer pair). */
async function dropRescuedLocked(userId: string, stillLocked: () => Promise<boolean>): Promise<void> {
  if (await stillLocked()) await redis.del(rescueKey(userId)).catch(() => {});
}

async function keepRescued(userId: string, fresh: FreshCodexCreds): Promise<void> {
  const day = 24 * 60 * 60;
  const untilExpiry = fresh.expiresAt ? Math.ceil((fresh.expiresAt - Date.now()) / 1000) + day : 30 * day;
  const ttl = Math.min(Math.max(untilExpiry, 60 * 60), 30 * day);
  await redis.setex(rescueKey(userId), ttl, JSON.stringify(fresh)).catch(() => {});
}

async function readRescued(userId: string): Promise<FreshCodexCreds | null> {
  const raw = await redis.get<string | FreshCodexCreds>(rescueKey(userId)).catch(() => null);
  if (!raw) return null;
  try {
    const value = typeof raw === "string" ? (JSON.parse(raw) as FreshCodexCreds) : raw;
    return value && typeof value.accessToken === "string" ? value : null;
  } catch {
    return null;
  }
}

/** Forget an unsaved rotation (ChatGPT disconnected). */
export async function clearRescuedCodexCredentials(userId: string): Promise<void> {
  await redis.del(rescueKey(userId)).catch(() => {});
}

/** True when the stored token is (nearly) expired and must be refreshed. */
export function codexNeedsRefresh(expiresAt: number | null, now = Date.now()): boolean {
  const at = expiresAt ?? 0;
  return at > 0 && at < now + 5 * 60 * 1000;
}

/**
 * The user's Codex credentials, refreshed when within 5 minutes of expiry.
 * Returns the COMPLETE set (access + refresh + expiry), or null only when the
 * user must reconnect ChatGPT: no credentials, or OpenAI rejected the refresh
 * token and no newer set exists. An outage returns the existing set.
 *
 * The LLM proxy calls this on every Codex request, so refreshes are
 * serialized per user, and always decided on the credentials as they are
 * once the lock is held: a refresh token is single-use, and sending one that
 * was already used makes OpenAI reject it as reuse (which can revoke the
 * sign-in).
 */
export async function getFreshCodexCredentials(
  creds: CodexOAuthCreds,
  userId: string,
): Promise<FreshCodexCreds | null> {
  if (!creds.codexOAuthAccessToken) return null;
  const current: FreshCodexCreds = {
    accessToken: creds.codexOAuthAccessToken,
    refreshToken: creds.codexOAuthRefreshToken,
    expiresAt: creds.codexOAuthExpiresAt,
  };
  if (!codexNeedsRefresh(creds.codexOAuthExpiresAt)) return current;
  // (An unsaved rotation, if any, is used and saved under the lock below.)

  const outcome = await withRefreshLock(userId, async (stillLocked) => {
    const generation = await signInGeneration(userId);
    // Whatever we were handed may be stale: read again now that we hold the lock.
    let stored: Awaited<ReturnType<typeof getUserCredentials>>;
    try {
      await invalidateCredentialsCache(userId);
      stored = await getUserCredentials(userId);
    } catch {
      return current; // can't see the latest: don't refresh blind
    }
    if (!stored.codexOAuthAccessToken) {
      // Disconnected: an unsaved rotation of that sign-in goes too.
      await dropRescuedLocked(userId, stillLocked);
      return null;
    }
    const storedSet: FreshCodexCreds = {
      accessToken: stored.codexOAuthAccessToken,
      refreshToken: stored.codexOAuthRefreshToken,
      expiresAt: stored.codexOAuthExpiresAt,
    };
    const rescuedNow = await readRescued(userId);
    const latest = newestOf(storedSet, rescuedNow);
    if (rescuedNow && latest === rescuedNow) {
      // An unsaved rotation: save it now that we hold the lock (if we still
      // do: the reads above may have been slow).
      if (await signInChanged(userId, generation)) return null;
      if (!(await stillLocked())) return rescuedNow;
      try {
        await setUserCredentials(userId, {
          codexOAuthAccessToken: rescuedNow.accessToken,
          codexOAuthRefreshToken: rescuedNow.refreshToken,
          codexOAuthExpiresAt: rescuedNow.expiresAt,
        });
        await dropRescuedLocked(userId, stillLocked);
      } catch {
        // Still unsaved: the copy stays.
      }
    } else if (rescuedNow) {
      // The store has caught up (or moved past it).
      await dropRescuedLocked(userId, stillLocked);
    }
    if (!codexNeedsRefresh(latest.expiresAt)) return latest;
    if (!latest.refreshToken) return null;
    // A refresh token is single-use: send it only while surely still holding
    // the lock (a slow read above may have outlived it, and someone else may
    // have spent this token since).
    if (!(await stillLocked())) return latest;
    return refreshLocked(latest, userId, generation, stillLocked);
  });
  // No refresh without the lock: hand back what we have (it may still work,
  // and the next request tries again).
  return outcome === LOCK_TIMEOUT ? current : outcome;
}

function newestOf(a: FreshCodexCreds, b: FreshCodexCreds | null): FreshCodexCreds {
  if (!b) return a;
  return (b.expiresAt ?? 0) > (a.expiresAt ?? 0) ? b : a;
}

const REFRESH_LOCK_TTL_SECONDS = 30;
const LOCK_TIMEOUT = Symbol("lock-timeout");

/** Compare-and-delete (the test fake recognises it by its first line). */
const RELEASE_LOCK_SCRIPT = `-- botflow:compare-and-delete
if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end
return 0`;

/**
 * Run `fn` holding the user's refresh lock (longer than a refresh's 15s
 * timeout plus its save). Without Redis (local dev) there is no lock. When
 * the lock can't be had within ~20s, gives up with LOCK_TIMEOUT rather than
 * refreshing unlocked.
 */
async function withRefreshLock<T>(
  userId: string,
  fn: (stillLocked: () => Promise<boolean>) => Promise<T>,
  waitMs = 20_000,
): Promise<T | typeof LOCK_TIMEOUT> {
  if (!REDIS_CONFIGURED) return fn(async () => true);
  const key = `codex-refresh-lock:${userId}`;
  const token = randomUUID();
  const deadline = Date.now() + waitMs;
  const ttlMs = REFRESH_LOCK_TTL_SECONDS * 1000;
  // Until when the lock is surely ours (from just before it was taken or
  // last renewed), less a margin for the write that follows a check.
  let leaseUntil = 0;
  for (;;) {
    const asked = Date.now();
    const got = await redis.set(key, token, { nx: true, ex: REFRESH_LOCK_TTL_SECONDS }).catch(() => null);
    if (got === "OK") { leaseUntil = asked + ttlMs - 5_000; break; }
    if (Date.now() >= deadline) return LOCK_TIMEOUT;
    await new Promise((r) => setTimeout(r, 250));
  }
  /**
   * Still ours? Renews it for another TTL if so.
   * It is ours if the renewal finds a key and that key is ours (renewing
   * first, the key can't expire before the check). An answer that says
   * otherwise counts as lost. A Redis error counts as lost only past the
   * lease: within it nobody else can hold the lock, and dropping a
   * just-rotated pair on a Redis blip would cost the user their sign-in.
   */
  const stillLocked = async () => {
    const asked = Date.now();
    let held: string | null;
    try {
      if ((await redis.expire(key, REFRESH_LOCK_TTL_SECONDS)) !== 1) return false;
      held = await redis.get<string>(key);
    } catch {
      // Judged now, not when asked: the call may have hung past the lease.
      return Date.now() < leaseUntil;
    }
    if (held !== token) return false;
    leaseUntil = asked + ttlMs - 5_000;
    // A reply can arrive late: the lease must still be running now.
    return Date.now() < leaseUntil;
  };
  try {
    return await fn(stillLocked);
  } finally {
    // Delete it only if it is still ours, in one step (a separate GET and DEL
    // could delete a lock someone took in between). If that fails, it expires.
    await redis.eval(RELEASE_LOCK_SCRIPT, [key], [token]).catch(() => {});
  }
}

/** The sign-in couldn't be changed right now (a refresh held the lock). */
export class CodexSignInBusyError extends Error {
  constructor() {
    super("Your ChatGPT sign-in is being refreshed right now. Try again in a moment.");
  }
}

/** The lock was lost before the write (nothing was written). */
export class CodexSignInLockLostError extends CodexSignInBusyError {}

/**
 * Change the user's ChatGPT sign-in (sign in, disconnect) holding the lock
 * refreshes take, so neither a refresh nor the save of an unsaved rotation
 * can land in between and write the old sign-in back. Waits past the lock's
 * lifetime (a refresh renews it only while it is still working); throws
 * CodexSignInBusyError rather than ever writing unlocked. `fn` calls
 * `changing()` right before it writes: it renews the lock (throwing
 * CodexSignInLockLostError if it was lost meanwhile, so nothing is written) and
 * bumps the sign-in generation, a second line of defence against a refresh
 * that outlived its lock. `fn` should also clear the unsaved rotation
 * (clearRescuedCodexCredentials).
 */
export async function withCodexSignInLock<T>(userId: string, fn: (changing: () => Promise<void>) => Promise<T>): Promise<T> {
  const result = await withRefreshLock(
    userId,
    (stillLocked) =>
      fn(async () => {
        if (!(await stillLocked())) throw new CodexSignInLockLostError();
        await redis.incr(generationKey(userId)).catch(() => {});
      }),
    (REFRESH_LOCK_TTL_SECONDS + 10) * 1000,
  );
  if (result === LOCK_TIMEOUT) throw new CodexSignInBusyError();
  return result;
}

/** Refresh `latest` (caller holds the lock and has just read it). */
async function refreshLocked(
  latest: FreshCodexCreds,
  userId: string,
  generation: string | null | typeof UNKNOWN,
  stillLocked: () => Promise<boolean>,
): Promise<FreshCodexCreds | null> {
  const outcome = await refreshCodexOAuthToken(latest.refreshToken!, userId, generation, stillLocked);
  if (outcome.kind === "refreshed") return outcome.creds;
  if (outcome.kind === "superseded") return null;
  if (outcome.kind === "transient") return latest;
  // Rejected: expired, revoked, or (despite the lock) already rotated by a
  // refresh that didn't go through us. A newer set stored since is still good.
  await invalidateCredentialsCache(userId);
  const stored = await getUserCredentials(userId);
  if (
    stored.codexOAuthAccessToken &&
    stored.codexOAuthRefreshToken &&
    stored.codexOAuthRefreshToken !== latest.refreshToken &&
    !codexNeedsRefresh(stored.codexOAuthExpiresAt)
  ) {
    return {
      accessToken: stored.codexOAuthAccessToken,
      refreshToken: stored.codexOAuthRefreshToken,
      expiresAt: stored.codexOAuthExpiresAt,
    };
  }
  return null;
}

/**
 * The ChatGPT account id an access token belongs to (its
 * `https://api.openai.com/auth`.`chatgpt_account_id` claim), for sign-ins
 * stored before the account id was saved separately. Not verified: it only
 * names the account to OpenAI, which checks it against the token itself.
 */
export function chatgptAccountId(accessToken: string): string | null {
  const payload = accessToken.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    const auth = claims["https://api.openai.com/auth"] as { chatgpt_account_id?: unknown } | undefined;
    return typeof auth?.chatgpt_account_id === "string" ? auth.chatgpt_account_id : null;
  } catch {
    return null;
  }
}

