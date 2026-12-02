import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { CodexSignInBusyError } from '@/lib/codex-oauth';
import { disconnectCodex } from '@/lib/oauth/codex-connect';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
// Up to ~40s waiting for the lock.
export const maxDuration = 60;

export async function POST() {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    await disconnectCodex(userId);

    return NextResponse.json({ ok: true });
  } catch (e) {
    if (e instanceof CodexSignInBusyError) {
      return NextResponse.json({ error: e.message }, { status: 503, headers: { 'Retry-After': '5' } });
    }
    console.error('Codex OAuth disconnect failed:', e);
    return NextResponse.json({ error: 'Failed to disconnect' }, { status: 500 });
  }
}
