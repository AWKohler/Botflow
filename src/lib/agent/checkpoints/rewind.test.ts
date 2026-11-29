/**
 * Undo and redo of a turn, end to end: the real rewind code, the real
 * checkpoint script running against a temp workspace, a real (in-process)
 * Postgres and the Redis fake.
 */
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { chatMessages } from '@/db/schema';
import { setupTestDb } from '@/test/db';
import { createProject } from '@/test/factories';
import { createLocalSandbox } from '@/test/local-sandbox';

const local = vi.hoisted(() => ({ current: null as null | import('@/test/local-sandbox').LocalSandbox, unreachable: false }));
vi.mock('@/lib/vercel-sandbox', () => ({
  getOrCreatePersistentSandbox: async () => {
    if (local.unreachable) throw new Error('sandbox unreachable');
    return local.current!.sandbox;
  },
}));

import { getClaudeCodeResumeAt, getClaudeCodeSessionId, setClaudeCodeSessionId } from '../claude-code/session-store';
import { setTurnRecord } from '../claude-code/turn-registry';
import { getOpenCodeSessionId, setOpenCodeSessionId } from '../opencode/session-store';
import { TURN_PART } from '../stream-parts';
import { createThread, noteTurnStarted, type Thread } from '../threads';
import { loadThreadConversation } from '../thread-queue';
import { redoRewind, rewindThread } from './rewind';
import { CHECKPOINT_LIB_SOURCE } from './script';
import { getUndoRecord, notRolledBack } from './undo-store';

const getDb = setupTestDb();
afterAll(() => local.current?.cleanup());

const OWNER = 'user_owner';
const T1 = 'aaaa0001';
const T2 = 'aaaa0002';
const HEAD_1 = '11111111-2222-4333-8444-555555555555';

function write(rel: string, content: string) {
  const file = path.join(local.current!.workspace, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function read(rel: string): string | null {
  const file = path.join(local.current!.workspace, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}
/** What a bridge does at the start of a turn. */
function snapshotBefore(turnId: string) {
  const harness = path.join(local.current!.root, 'snapshot.mjs');
  fs.writeFileSync(harness, `${CHECKPOINT_LIB_SOURCE}\nprocess.stdout.write(String(ckptSnapshot(process.argv[2])));`);
  const out = execFileSync(process.execPath, [harness, `turn/${turnId}/pre`], {
    env: { ...process.env, BOTFLOW_WORKSPACE: local.current!.workspace, BOTFLOW_CHECKPOINT_DIR: local.current!.checkpointDir },
    encoding: 'utf8',
  });
  expect(out).toMatch(/^[0-9a-f]{40}$/);
}

async function visibleIds(threadId: string): Promise<string[]> {
  const rows = await getDb()
    .select({ messageId: chatMessages.messageId })
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, threadId))
    .orderBy(asc(chatMessages.createdAt));
  const visible = await getDb()
    .select({ messageId: chatMessages.messageId })
    .from(chatMessages)
    .where(notRolledBack)
    .orderBy(asc(chatMessages.createdAt));
  expect(rows.length).toBe(4); // nothing is ever deleted by a rewind
  return visible.map((r) => r.messageId);
}

let project: Awaited<ReturnType<typeof createProject>>;
let thread: Thread;

/**
 * A thread with two turns. Turn 1 created app.txt; turn 2 (checkpointed)
 * edited it and added extra.txt.
 */
beforeEach(async () => {
  local.current?.cleanup();
  local.current = createLocalSandbox();
  local.unreachable = false;
  project = await createProject({ userId: OWNER });
  thread = await createThread(project, OWNER);
  const segmentId = thread.currentSegmentId!;
  const at = (n: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, n));
  const turnPart = (turnId: string, extra: Record<string, unknown>) => ({
    type: TURN_PART, id: `turn-${turnId}`, data: { turnId, checkpoint: true, files: [], ...extra },
  });
  await getDb().insert(chatMessages).values([
    { sessionId: thread.id, messageId: 'u1', role: 'user', segmentId, userId: OWNER, createdAt: at(1), content: { parts: [{ type: 'text', text: 'Create app.txt' }] } },
    { sessionId: thread.id, messageId: `turn-${T1}`, role: 'assistant', segmentId, createdAt: at(2), content: { parts: [{ type: 'text', text: 'Created.' }, turnPart(T1, { sessionHead: HEAD_1 })] } },
    { sessionId: thread.id, messageId: 'u2', role: 'user', segmentId, userId: OWNER, createdAt: at(3), content: { parts: [{ type: 'text', text: 'Make it louder' }] } },
    { sessionId: thread.id, messageId: `turn-${T2}`, role: 'assistant', segmentId, createdAt: at(4), content: { parts: [{ type: 'text', text: 'Louder now.' }, turnPart(T2, {})] } },
  ]);

  write('app.txt', 'hello\n');
  snapshotBefore(T2);
  write('app.txt', 'HELLO\n');
  write('extra.txt', 'new\n');

  await setClaudeCodeSessionId(thread.id, 'session-1');
  await setOpenCodeSessionId(thread.id, 'ses_oc');
});

describe('undo a turn', () => {
  test('files go back, the turn is hidden, and the agent resumes at the kept turn', async () => {
    const result = await rewindThread({ project, thread, turnId: T2, userId: OWNER });
    expect(result).toMatchObject({ ok: true, hidden: 2, prompt: { text: 'Make it louder' } });

    // Files: as they were before the turn.
    expect(read('app.txt')).toBe('hello\n');
    expect(read('extra.txt')).toBeNull();

    // Conversation: the turn and its prompt are hidden, not deleted.
    expect(await visibleIds(thread.id)).toEqual(['u1', `turn-${T1}`]);
    expect((await loadThreadConversation(thread.id, thread.currentSegmentId!)).map((m) => m.id)).toEqual(['u1', `turn-${T1}`]);

    // Claude Code keeps its session and resumes at the kept turn's last
    // entry; OpenCode starts fresh from the remaining conversation.
    expect(await getClaudeCodeSessionId(thread.id)).toBe('session-1');
    expect(await getClaudeCodeResumeAt(thread.id)).toBe(HEAD_1);
    expect(await getOpenCodeSessionId(thread.id)).toBeNull();

    expect(await getUndoRecord(thread.id)).toMatchObject({ turnId: T2, userId: OWNER, hidden: 2, promptText: 'Make it louder' });
  });

  test('redo brings back the files, the messages and the session pointers', async () => {
    await rewindThread({ project, thread, turnId: T2, userId: OWNER });
    const redone = await redoRewind({ project, thread });
    expect(redone).toEqual({ ok: true, restored: 2 });

    expect(read('app.txt')).toBe('HELLO\n');
    expect(read('extra.txt')).toBe('new\n');
    expect(await visibleIds(thread.id)).toEqual(['u1', `turn-${T1}`, 'u2', `turn-${T2}`]);
    expect(await getClaudeCodeSessionId(thread.id)).toBe('session-1');
    expect(await getClaudeCodeResumeAt(thread.id)).toBeNull();
    expect(await getOpenCodeSessionId(thread.id)).toBe('ses_oc');
    expect(await getUndoRecord(thread.id)).toBeNull();
    expect(await redoRewind({ project, thread })).toMatchObject({ ok: false, reason: 'nothing_to_redo' });
  });

  test('starting a new turn ends the chance to redo', async () => {
    await rewindThread({ project, thread, turnId: T2, userId: OWNER });
    await noteTurnStarted(thread.id);
    expect(await getUndoRecord(thread.id)).toBeNull();
  });
});

describe('an undo that cannot finish changes nothing', () => {
  async function expectUntouched() {
    expect(read('app.txt')).toBe('HELLO\n');
    expect(read('extra.txt')).toBe('new\n');
    expect(await visibleIds(thread.id)).toEqual(['u1', `turn-${T1}`, 'u2', `turn-${T2}`]);
    expect(await getClaudeCodeResumeAt(thread.id)).toBeNull();
    expect(await getUndoRecord(thread.id)).toBeNull();
  }

  test('while another chat in the project has an agent running', async () => {
    const other = await createThread(project, OWNER);
    await setTurnRecord(project.id, { turnId: 'bbbb0001', threadId: other.id, eventFile: '/tmp/x', startedAt: Date.now() });
    expect(await rewindThread({ project, thread, turnId: T2, userId: OWNER })).toMatchObject({ ok: false, reason: 'project_busy' });
    await expectUntouched();
  });

  test('while this chat has an agent running', async () => {
    await setTurnRecord(project.id, { turnId: 'bbbb0002', threadId: thread.id, eventFile: '/tmp/x', startedAt: Date.now() });
    expect(await rewindThread({ project, thread, turnId: T2, userId: OWNER })).toMatchObject({ ok: false, reason: 'thread_busy' });
    await expectUntouched();
  });

  test('when the turn has no checkpoint', async () => {
    // Turn 1 was never snapshotted.
    expect(await rewindThread({ project, thread, turnId: T1, userId: OWNER })).toMatchObject({ ok: false, reason: 'no_checkpoint' });
    await expectUntouched();
  });

  test('when the sandbox cannot be reached', async () => {
    local.unreachable = true;
    expect(await rewindThread({ project, thread, turnId: T2, userId: OWNER })).toMatchObject({ ok: false, reason: 'restore_failed' });
    local.unreachable = false;
    await expectUntouched();
  });

  test('for a turn that is not in the chat', async () => {
    expect(await rewindThread({ project, thread, turnId: 'zzzz9999', userId: OWNER })).toMatchObject({ ok: false, reason: 'turn_not_found' });
    expect(await rewindThread({ project, thread, turnId: '../../etc', userId: OWNER })).toMatchObject({ ok: false, reason: 'turn_not_found' });
    await expectUntouched();
  });
});
