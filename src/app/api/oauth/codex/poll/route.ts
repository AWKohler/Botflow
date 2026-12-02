import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { pollCodexSignIn } from '@/lib/oauth/codex-connect';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Up to ~40s waiting for the lock, then two OpenAI calls of at most 10s each.
export const maxDuration = 90;

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    const blocked = await enforce(identifierFor(userId, req), 'oauthPoll');
    if (blocked) return blocked;

    const { device_auth_id, user_code } = await req.json() as {
      device_auth_id: string;
      user_code: string;
    };

    if (!device_auth_id || !user_code) {
      return NextResponse.json({ error: 'Missing device_auth_id or user_code' }, { status: 400 });
    }

    return NextResponse.json({ status: await pollCodexSignIn(userId, device_auth_id, user_code) });
  } catch (e) {
    console.error('Codex OAuth poll error:', e);
    return NextResponse.json({ status: 'failed' });
  }
}
