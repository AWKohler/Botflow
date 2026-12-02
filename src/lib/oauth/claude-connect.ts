/**
 * Claude plan sign-in (OAuth with PKCE, code pasted back by the person).
 *
 * `principal` is whose sign-in it is: a user id (Settings → Connections), or
 * a hackathon's service principal (the admin connecting a plan for an event).
 * Both are stored through user-credentials.ts.
 */
import crypto from "node:crypto";
import { clearUserCredentials, setUserCredentials } from "@/lib/user-credentials";

const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";
const TOKEN_ENDPOINT = "https://platform.claude.com/v1/oauth/token";
const SCOPES = "org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload";

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

/**
 * The page to send the person to, and the PKCE verifier the browser keeps and
 * sends back with the code (it is the client-side secret of the flow).
 */
export function startClaudeSignIn(): { authUrl: string; verifier: string } {
  const verifier = base64url(crypto.randomBytes(32));
  const challenge = base64url(crypto.createHash("sha256").update(verifier).digest());
  const params = new URLSearchParams({
    code: "true",
    client_id: CLIENT_ID,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: verifier,
    access_type: "offline",
    prompt: "consent",
  });
  return { authUrl: `https://claude.ai/oauth/authorize?${params.toString()}`, verifier };
}

/** Redeem the pasted code and store the tokens for `principal`. False when Anthropic refuses it. */
export async function completeClaudeSignIn(principal: string, code: string, verifier: string): Promise<boolean> {
  const tokenRes = await fetch(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: code.trim(),
      state: verifier.trim(),
      redirect_uri: REDIRECT_URI,
      code_verifier: verifier.trim(),
    }),
  });
  if (!tokenRes.ok) {
    console.error("Token exchange failed:", tokenRes.status, await tokenRes.text());
    return false;
  }
  const tokens = (await tokenRes.json()) as { access_token: string; refresh_token?: string; expires_in?: number };
  const expiresAt = tokens.expires_in
    ? Date.now() + tokens.expires_in * 1000 - 5 * 60 * 1000 // 5-min buffer
    : null;
  await setUserCredentials(principal, {
    claudeOAuthAccessToken: tokens.access_token,
    claudeOAuthRefreshToken: tokens.refresh_token ?? null,
    claudeOAuthExpiresAt: expiresAt,
  });
  return true;
}

export async function disconnectClaude(principal: string): Promise<void> {
  await clearUserCredentials(principal, ["claudeOAuthAccessToken", "claudeOAuthRefreshToken", "claudeOAuthExpiresAt"]);
}
