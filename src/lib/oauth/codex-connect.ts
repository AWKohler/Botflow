/**
 * ChatGPT plan sign-in (OpenAI's device-code flow for Codex).
 *
 * `principal` is whose sign-in it is: a user id (Settings → Connections), or
 * a hackathon's service principal. Redeeming and saving run under the same
 * lock token refreshes take (codex-oauth.ts), per principal.
 */
import { clearUserCredentials, setUserCredentials } from "@/lib/user-credentials";
import {
  CodexSignInBusyError,
  CodexSignInLockLostError,
  clearRescuedCodexCredentials,
  withCodexSignInLock,
} from "@/lib/codex-oauth";

const CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";

export interface CodexDeviceCode {
  user_code: string;
  verification_url: string;
  device_auth_id: string;
  interval: number;
}

/** Ask OpenAI for a device code. Null when it refuses. */
export async function startCodexSignIn(): Promise<CodexDeviceCode | null> {
  const res = await fetch("https://auth.openai.com/api/accounts/deviceauth/usercode", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
  });
  if (!res.ok) {
    console.error("Codex device auth start failed:", res.status, await res.text());
    return null;
  }
  const data = (await res.json()) as { user_code: string; verification_url?: string; device_auth_id: string; interval: number };
  return {
    user_code: data.user_code,
    verification_url: data.verification_url || "https://auth.openai.com/codex/device",
    device_auth_id: data.device_auth_id,
    interval: data.interval,
  };
}

function extractAccountId(idToken: string): string | null {
  try {
    const parts = idToken.split(".");
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (payload.chatgpt_account_id) return payload.chatgpt_account_id;
    const nsKey = "https://api.openai.com/auth.chatgpt_account_id";
    if (payload[nsKey]) return payload[nsKey];
    if (payload.organizations && Array.isArray(payload.organizations) && payload.organizations.length > 0) {
      return payload.organizations[0].id ?? null;
    }
    return null;
  } catch {
    return null;
  }
}

export type CodexPollStatus = "pending" | "success" | "failed";

/**
 * Check whether the person has approved the device code; when they have,
 * redeem it and store the tokens for `principal`.
 *
 * The whole redeem-and-save runs under the sign-in lock, so a token refresh
 * can't save the old sign-in over it, and a busy lock leaves the code
 * unredeemed: the next check simply tries again.
 */
export async function pollCodexSignIn(principal: string, deviceAuthId: string, userCode: string): Promise<CodexPollStatus> {
  try {
    return await withCodexSignInLock<CodexPollStatus>(principal, async (changing) => {
      // Check if device auth has been completed. Both calls time out well
      // inside the lock's 30 seconds.
      let tokenRes: Response;
      try {
        tokenRes = await fetch("https://auth.openai.com/api/accounts/deviceauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ device_auth_id: deviceAuthId, user_code: userCode }),
          signal: AbortSignal.timeout(10_000),
        });
      } catch {
        // Slow or unreachable: most likely nothing was handed out, so check
        // again (a code that was handed out is lost, and the next check or
        // the device code's own expiry ends the sign-in).
        return "pending";
      }
      if (tokenRes.status === 403 || tokenRes.status === 404) return "pending";
      if (!tokenRes.ok) return "failed";

      const tokenData = (await tokenRes.json()) as { authorization_code: string; code_verifier: string };

      // Exchange authorization code for tokens
      const exchangeRes = await fetch("https://auth.openai.com/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: tokenData.authorization_code,
          redirect_uri: "https://auth.openai.com/deviceauth/callback",
          client_id: CODEX_CLIENT_ID,
          code_verifier: tokenData.code_verifier,
        }).toString(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!exchangeRes.ok) {
        console.error("Codex token exchange failed:", exchangeRes.status, await exchangeRes.text());
        return "failed";
      }
      const tokens = (await exchangeRes.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        id_token?: string;
      };
      const accountId = tokens.id_token ? extractAccountId(tokens.id_token) : null;
      const expiresAt = tokens.expires_in ? Date.now() + tokens.expires_in * 1000 - 5 * 60 * 1000 : null;

      // Throws (nothing written) if the lock was lost meanwhile.
      await changing();
      await setUserCredentials(principal, {
        codexOAuthAccessToken: tokens.access_token,
        codexOAuthRefreshToken: tokens.refresh_token ?? null,
        codexOAuthExpiresAt: expiresAt,
        codexOAuthAccountId: accountId,
      });
      // A fresh sign-in replaces any unsaved rotation of the old one.
      await clearRescuedCodexCredentials(principal);
      return "success";
    });
  } catch (e) {
    // Lost the lock after redeeming the code: the code is spent, start over.
    if (e instanceof CodexSignInLockLostError) return "failed";
    // Never got the lock: nothing was redeemed, the next check tries again.
    if (e instanceof CodexSignInBusyError) return "pending";
    throw e;
  }
}

/** Forget the sign-in. Throws CodexSignInBusyError when a refresh holds the lock. */
export async function disconnectCodex(principal: string): Promise<void> {
  await withCodexSignInLock(principal, async (changing) => {
    await changing();
    await clearUserCredentials(principal, [
      "codexOAuthAccessToken",
      "codexOAuthRefreshToken",
      "codexOAuthExpiresAt",
      "codexOAuthAccountId",
    ]);
    await clearRescuedCodexCredentials(principal);
  });
}
