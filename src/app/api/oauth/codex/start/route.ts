import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { startCodexSignIn } from '@/lib/oauth/codex-connect';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const blocked = await enforce(identifierFor(userId, req), 'oauthStart');
    if (blocked) return blocked;

    const started = await startCodexSignIn();
    if (!started) return NextResponse.json({ error: 'Failed to start device auth' }, { status: 502 });
    return NextResponse.json(started);
  } catch (e) {
    console.error('Codex OAuth start error:', e);
    return NextResponse.json({ error: 'Failed to start device auth' }, { status: 500 });
  }
}
