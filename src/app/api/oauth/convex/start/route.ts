import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { signConvexOAuthState } from '@/lib/convex-oauth-state';
import { isHackathonAdmin } from '@/lib/panel/auth';
import { isUuid } from '@/lib/hackathon/shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const CLIENT_ID = process.env.CONVEX_OAUTH_CLIENT_ID!;
const APP_URL = process.env.NEXT_PUBLIC_APP_URL!;
const REDIRECT_URI = `${APP_URL}/api/oauth/convex/callback`;

export async function GET(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const blocked = await enforce(identifierFor(userId, req), 'oauthStart');
  if (blocked) return blocked;

  if (!CLIENT_ID) return NextResponse.json({ error: 'Convex OAuth not configured' }, { status: 500 });

  const { searchParams } = new URL(req.url);
  const returnTo = searchParams.get('return_to') || '/';

  // HMAC-signed so the callback can trust the embedded userId (an unsigned state
  // could be forged with a victim's userId to bind an attacker's Convex team).
  // ?hackathon=<id>: the admin is connecting a hackathon's Convex account
  // (stored on the hackathon by the callback, never on their own account).
  const hackathonId = searchParams.get('hackathon');
  if (hackathonId && (!isUuid(hackathonId) || !isHackathonAdmin(userId))) {
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  const state = signConvexOAuthState({ userId, returnTo, ts: Date.now(), ...(hackathonId ? { hackathonId } : {}) });
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    state,
  });

  const authUrl = `https://dashboard.convex.dev/oauth/authorize/team?${params.toString()}`;
  return NextResponse.json({ authUrl });
}
