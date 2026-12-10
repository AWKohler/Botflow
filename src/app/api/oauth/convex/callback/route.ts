import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { setUserCredentials } from '@/lib/user-credentials';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { verifyConvexOAuthState } from '@/lib/convex-oauth-state';
import { isHackathonAdmin } from '@/lib/panel/auth';
import { hackathonPrincipal } from '@/lib/hackathon/turn';
import { getHackathonRow, touchHackathon } from '@/lib/hackathon/store';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CLIENT_ID = process.env.CONVEX_OAUTH_CLIENT_ID!;
const CLIENT_SECRET = process.env.CONVEX_OAUTH_CLIENT_SECRET!;
const APP_URL = process.env.NEXT_PUBLIC_APP_URL!;
const REDIRECT_URI = `${APP_URL}/api/oauth/convex/callback`;

export async function GET(req: NextRequest) {
  const origin = new URL(req.url).origin;
  const { userId } = await auth();
  if (!userId) return NextResponse.redirect(`${origin}/sign-in`);

  const blocked = await enforce(identifierFor(userId, req), 'oauthExchange');
  if (blocked) return blocked;

  const { searchParams } = new URL(req.url);
  const code = searchParams.get('code');
  const stateParam = searchParams.get('state');

  // Verify the HMAC-signed state. A tampered/forged state fails verification, so
  // the embedded userId is trustworthy.
  const decoded = stateParam ? verifyConvexOAuthState(stateParam) : null;

  // Only honor a same-site path returnTo (no open redirect to //evil.com).
  const returnTo =
    decoded && decoded.returnTo.startsWith('/') && !decoded.returnTo.startsWith('//')
      ? decoded.returnTo
      : '/';

  // Back to where the flow started, with the outcome as a query parameter
  // (the return path may carry a query of its own).
  const back = (key: 'convex_error' | 'convex_connected', value: string) => {
    const target = new URL(returnTo, origin);
    target.searchParams.set(key, value);
    return NextResponse.redirect(target);
  };

  // CSRF defense: the session completing this callback must be the SAME user who
  // started the flow, and the state must be fresh (<=15 min). Otherwise an
  // attacker could get a logged-in victim to complete an OAuth flow the attacker
  // started, binding the attacker's Convex team as the victim's BYOC connection
  // (the victim's app data would then deploy to the attacker's Convex backend).
  const STATE_TTL_MS = 15 * 60 * 1000;
  if (!decoded || decoded.userId !== userId || Date.now() - decoded.ts > STATE_TTL_MS) {
    return back('convex_error', 'invalid_state');
  }

  // A hackathon's Convex account: only the admin may connect one, and only to
  // a hackathon that exists.
  const hackathonId = decoded.hackathonId ?? null;
  if (hackathonId && (!isHackathonAdmin(userId) || !(await getHackathonRow(hackathonId)))) {
    return back('convex_error', 'invalid_state');
  }

  if (!code) return back('convex_error', 'no_code');

  try {
    const body = new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT_URI,
      code,
    });

    const tokenRes = await fetch('https://api.convex.dev/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    const tokenData = await tokenRes.json() as Record<string, unknown>;

    if (!tokenData.access_token) {
      console.error('Convex OAuth token exchange failed');
      return back('convex_error', 'token_exchange');
    }

    const accessToken = String(tokenData.access_token);

    // Extract team slug from token (format: "team:<slug>|<jwt>")
    const teamMatch = accessToken.match(/^team:([^|]+)\|/);
    const convexTeamId = teamMatch ? teamMatch[1] : null;

    // Capture a refresh token + expiry if Convex issues them, so provisioning can
    // refresh later instead of bricking when the access token expires. (If Convex
    // issues neither, these stay null — same as before.)
    const refreshToken = typeof tokenData.refresh_token === 'string' ? tokenData.refresh_token : null;
    const expiresIn = typeof tokenData.expires_in === 'number' ? tokenData.expires_in : null;
    const expiresAt = expiresIn ? Date.now() + expiresIn * 1000 : null;

    if (hackathonId) {
      // Stored on the hackathon; the admin's own Convex connection and
      // backend preference are untouched.
      await setUserCredentials(hackathonPrincipal(hackathonId), {
        convexOAuthAccessToken: accessToken,
        convexOAuthRefreshToken: refreshToken,
        convexOAuthExpiresAt: expiresAt,
        convexTeamId,
      });
      await touchHackathon(hackathonId);
      return back('convex_connected', '1');
    }

    await setUserCredentials(userId, {
      convexOAuthAccessToken: accessToken,
      convexOAuthRefreshToken: refreshToken,
      convexOAuthExpiresAt: expiresAt,
      convexBackendPreference: 'user',
      ...(convexTeamId ? { convexTeamId } : {}),
    });

    return back('convex_connected', '1');
  } catch (e) {
    console.error('Convex OAuth callback failed:', e);
    return back('convex_error', 'server');
  }
}
