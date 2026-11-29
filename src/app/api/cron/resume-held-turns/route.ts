/**
 * Start held agent turns whose time has come.
 *
 * A message can be queued on a thread with a "not before" time: "resume
 * when my usage limit resets" (see the queue route). While someone has the
 * project open, their panel starts it on time. This sweep covers everyone
 * else, so a turn promised for 3:40 PM starts even with every tab closed.
 * It only nudges the normal queue drain, which claims rows atomically and is
 * safe to run from several places at once.
 *
 * Triggered by Vercel cron (see vercel.json), authorized by CRON_SECRET via
 * the Authorization header ONLY.
 */
import { NextResponse } from 'next/server';
import { timingSafeEqual } from 'node:crypto';
import { drainThreadQueue, listDueHeldThreads } from '@/lib/agent/thread-queue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function isAuthorized(req: Request): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    console.error('[resume-held-turns] CRON_SECRET is not set');
    return false;
  }
  const provided = Buffer.from(req.headers.get('authorization') ?? '', 'utf-8');
  const expected = Buffer.from(`Bearer ${cronSecret}`, 'utf-8');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export async function GET(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
  }
  const origin = new URL(req.url).origin;
  const due = await listDueHeldThreads();
  let started = 0;
  for (const { projectId, threadId } of due) {
    try {
      const outcome = await drainThreadQueue({ projectId, threadId, origin });
      if (outcome.started) started += 1;
    } catch (err) {
      console.error('[resume-held-turns] drain failed:', err);
    }
  }
  return NextResponse.json({ ok: true, due: due.length, started });
}
