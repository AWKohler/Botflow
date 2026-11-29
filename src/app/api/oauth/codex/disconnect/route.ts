import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { clearUserCredentials } from '@/lib/user-credentials';
import { clearRescuedCodexCredentials, withCodexSignInLock } from '@/lib/codex-oauth';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST() {
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

    await withCodexSignInLock(userId, async () => {
      await clearUserCredentials(userId, [
        'codexOAuthAccessToken',
        'codexOAuthRefreshToken',
        'codexOAuthExpiresAt',
        'codexOAuthAccountId',
      ]);
      await clearRescuedCodexCredentials(userId);
    });

    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error('Codex OAuth disconnect failed:', e);
    return NextResponse.json({ error: 'Failed to disconnect' }, { status: 500 });
  }
}
