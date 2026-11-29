/**
 * POST /api/projects/:id/threads/:threadId/steer — { text, id? }
 *
 * Send a message INTO the thread's running turn: the agent reads it at its
 * next step instead of after the turn ends. Only the person who started the
 * turn may steer it (the turn runs on their account), and only when the
 * agent running it supports steering.
 *
 * Whenever the message cannot be delivered that way (nothing is running,
 * someone else's turn, the agent just finished) it is queued as a normal
 * message, so what was typed is never lost. The response says which
 * happened: `{ delivered: true }` or `{ delivered: false, queueId }`.
 */
import { randomUUID } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth/server';
import { requireProjectAccess } from '@/lib/project-access';
import { enforce, identifierFor } from '@/lib/rate-limit';
import { getOrCreatePersistentSandbox } from '@/lib/vercel-sandbox';
import { capabilitiesFor } from '@/lib/agent/capabilities';
import { getTurnRecord, isTurnLive } from '@/lib/agent/claude-code/turn-registry';
import { MAX_STEER_CHARS, sendSteer } from '@/lib/agent/steer';
import { drainThreadQueue, enqueueMessage, QUEUED_ROUTING_REASON_KEY } from '@/lib/agent/thread-queue';
import { getThread } from '@/lib/agent/threads';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; threadId: string }> },
) {
  const { id, threadId } = await params;
  try {
    const { userId } = await auth();
    if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    // A steer may fall back to the queue, which can start a turn.
    const blocked = await enforce(identifierFor(userId, req), 'agent');
    if (blocked) return blocked;
    const access = await requireProjectAccess(id, userId);
    if (!access) return NextResponse.json({ error: 'Not found' }, { status: 404 });
    if (!(await getThread(id, threadId))) return NextResponse.json({ error: 'Not found' }, { status: 404 });

    const body = (await req.json().catch(() => ({}))) as { text?: unknown; id?: unknown; routingReason?: unknown };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return NextResponse.json({ error: 'A message is required' }, { status: 400 });
    if (text.length > MAX_STEER_CHARS) {
      return NextResponse.json({ error: 'That message is too long to send into a running turn. Queue it instead.' }, { status: 400 });
    }
    const steerId = typeof body.id === 'string' && /^[0-9a-f-]{36}$/i.test(body.id) ? body.id : randomUUID();

    const record = await getTurnRecord(id, threadId).catch(() => null);
    const steerable =
      isTurnLive(record) &&
      record?.userId === userId &&
      capabilitiesFor(record.backend ?? 'claude-code').steering;

    if (steerable) {
      try {
        const sandbox = await getOrCreatePersistentSandbox(id);
        if ((await sendSteer(sandbox, threadId, { id: steerId, text, userId })) === 'sent') {
          return NextResponse.json({ ok: true, delivered: true, steerId });
        }
      } catch (err) {
        console.error('[steer] delivery failed, queueing instead:', err);
      }
    }

    // Not deliverable into a turn: it waits its turn like any other message.
    const item = await enqueueMessage({
      projectId: id,
      threadId,
      userId,
      message: {
        id: steerId,
        role: 'user',
        parts: [{ type: 'text', text }],
        ...(typeof body.routingReason === 'string'
          ? { metadata: { [QUEUED_ROUTING_REASON_KEY]: body.routingReason } }
          : {}),
      },
    });
    const drain = await drainThreadQueue({ projectId: id, threadId, origin: new URL(req.url).origin });
    return NextResponse.json({ ok: true, delivered: false, queueId: item.id, drain });
  } catch (err) {
    console.error('POST /api/projects/[id]/threads/[threadId]/steer failed:', err);
    return NextResponse.json({ error: 'Failed to send message' }, { status: 500 });
  }
}
