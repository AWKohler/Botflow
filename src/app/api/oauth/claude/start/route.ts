import { NextResponse, type NextRequest } from 'next/server';
import { auth } from '@/lib/auth/server';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { startClaudeSignIn } from '@/lib/oauth/claude-connect';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    // Key by userId, falling back to IP so unauthed probes are still bounded.
    const blocked = await enforce(identifierFor(userId, req), 'oauthStart');
    if (blocked) return blocked;

    // The verifier goes back to the client — it stores it in component state and
    // sends it back with the exchange request (PKCE verifier is a client-side secret)
    return NextResponse.json(startClaudeSignIn());
  } catch (e) {
    console.error('OAuth start failed:', e);
    return NextResponse.json({ error: 'Failed to start OAuth flow' }, { status: 500 });
  }
}
