import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { completeClaudeSignIn } from '@/lib/oauth/claude-connect';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    // Tight guard against token/code-grinding: each call hits Anthropic's token
    // endpoint with attacker-supplied code+verifier. Key by userId (or client IP).
    const blocked = await enforce(identifierFor(userId, req), 'oauthExchange');
    if (blocked) return blocked;

    const { code, verifier } = await req.json() as { code: string; verifier: string };
    if (!code?.trim()) return NextResponse.json({ error: 'Missing code' }, { status: 400 });
    if (!verifier?.trim()) return NextResponse.json({ error: 'Missing verifier' }, { status: 400 });

    // Exchange code for tokens — verifier is provided by the client (PKCE client-side secret)
    if (!(await completeClaudeSignIn(userId, code, verifier))) {
      return NextResponse.json(
        { error: 'Authorization failed. Make sure you copied the correct code and try again.' },
        { status: 400 }
      );
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error('OAuth exchange failed:', e);
    return NextResponse.json({ error: 'Failed to exchange token' }, { status: 500 });
  }
}
