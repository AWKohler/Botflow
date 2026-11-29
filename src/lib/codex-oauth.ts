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
  try {
    await setUserCredentials(userId, {
      codexOAuthAccessToken: fresh.accessToken,
      codexOAuthRefreshToken: fresh.refreshToken,
      codexOAuthExpiresAt: fresh.expiresAt,
    });
  } catch (e) {
    // The old pair is already dead. The turn still gets the new one, and the
    // next turn adopts it from the sandbox (shouldAdoptSandboxCodexAuth).
    console.error("Codex token refresh could not be persisted:", e);
  }
  return { kind: "refreshed", creds: fresh };
}

/** True when the stored token is (nearly) expired and must be refreshed. */
export function codexNeedsRefresh(expiresAt: number | null, now = Date.now()): boolean {
  const at = expiresAt ?? 0;
  return at > 0 && at < now + 5 * 60 * 1000;
}

/**
 * The user's Codex credentials, refreshed proactively when within 5 minutes
 * of expiry. Returns the COMPLETE set to write into the sandbox — never a
 * fresh access token paired with the pre-rotation refresh token.
 *
 * Returns null only when the user must reconnect ChatGPT: no credentials, or
 * OpenAI rejected the refresh token and no newer set is stored. An outage
 * returns the existing set unchanged, because its refresh token is still good
 * and OpenCode refreshes for itself once the token really expires.
 *
 * The proactive refresh matters on the OpenCode path: the set is written into
 * the sandbox at turn start and must survive the whole turn.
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
  if (!creds.codexOAuthRefreshToken) return null;

  // One refresh per user at a time. The proxy asks on every request, and two
  // refreshes with the same (single-use) refresh token make OpenAI reject the
  // second as reuse, which can revoke the sign-in.
  return withRefreshLock(userId, async (waited) => {
    if (waited) {
      // Someone else may have refreshed while we waited: use their set.
      await invalidateCredentialsCache(userId);
      const stored = await getUserCredentials(userId);
      if (stored.codexOAuthAccessToken && !codexNeedsRefresh(stored.codexOAuthExpiresAt)) {
        return {
          accessToken: stored.codexOAuthAccessToken,
          refreshToken: stored.codexOAuthRefreshToken,
          expiresAt: stored.codexOAuthExpiresAt,
        };
      }
      if (stored.codexOAuthRefreshToken && stored.codexOAuthRefreshToken !== creds.codexOAuthRefreshToken) {
        creds = { ...creds, codexOAuthRefreshToken: stored.codexOAuthRefreshToken };
      }
    }
    return refreshLocked(creds, current, userId);
  });
}

const REFRESH_LOCK_TTL_SECONDS = 30;

/**
 * Run `fn` holding the user's refresh lock. `waited` tells it another holder
 * came first. Without Redis (local dev) there is no lock, and when the lock
 * can't be had within ~20s the refresh goes ahead anyway: a stuck lock must
 * not stall every turn.
 */
async function withRefreshLock<T>(userId: string, fn: (waited: boolean) => Promise<T>): Promise<T> {
  if (!REDIS_CONFIGURED) return fn(false);
  const key = `codex-refresh-lock:${userId}`;
  const token = randomUUID();
  let waited = false;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const got = await redis.set(key, token, { nx: true, ex: REFRESH_LOCK_TTL_SECONDS }).catch(() => null);
    if (got === "OK") break;
    waited = true;
    if (Date.now() >= deadline) return fn(true);
    await new Promise((r) => setTimeout(r, 250));
  }
  try {
    return await fn(waited);
  } finally {
    const held = await redis.get<string>(key).catch(() => null);
    if (held === token) await redis.del(key).catch(() => {});
  }
}

async function refreshLocked(
  creds: CodexOAuthCreds,
  current: FreshCodexCreds,
  userId: string,
): Promise<FreshCodexCreds | null> {
  if (!creds.codexOAuthRefreshToken) return null;
  const outcome = await refreshCodexOAuthToken(creds.codexOAuthRefreshToken, userId);
  if (outcome.kind === "refreshed") return outcome.creds;
  if (outcome.kind === "transient") return current;

  // Rejected. A concurrent turn (another thread or project) may have just
  // rotated this same token, which makes the rejection expected: use its set.
  await invalidateCredentialsCache(userId);
  const stored = await getUserCredentials(userId);
  if (
    stored.codexOAuthAccessToken &&
    stored.codexOAuthRefreshToken &&
    stored.codexOAuthRefreshToken !== creds.codexOAuthRefreshToken &&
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

/**
 * Should a Codex credential pair found in the sandbox's OpenCode auth.json
 * replace the stored one? Only when it is NEWER — i.e. OpenCode refreshed
 * mid-turn and the route that would have persisted the rotation died. Never
 * when the stored pair is newer (a fresh sign-in, or our own server-side
 * refresh): adopting the sandbox's older pair would overwrite good tokens
 * with already-rotated, dead ones on every turn.
 */
export function shouldAdoptSandboxCodexAuth(
  sandbox: { access?: string; refresh?: string; expires?: number } | null | undefined,
  stored: { refreshToken: string | null; expiresAt: number | null },
): boolean {
  if (!sandbox?.access || !sandbox.refresh) return false;
  if (sandbox.refresh === stored.refreshToken) return false;
  return (sandbox.expires ?? 0) > (stored.expiresAt ?? 0);
}
