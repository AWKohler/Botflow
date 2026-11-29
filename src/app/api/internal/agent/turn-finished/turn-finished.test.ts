/**
 * The end-of-turn notify (sent by every bridge after its agent has exited):
 * the reply is saved, the resume pointer kept, and the turn's credentials
 * are revoked, so a token copied out of the sandbox stops working with the
 * turn.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createLocalSandbox } from '@/test/local-sandbox';
import { setupTestDb } from '@/test/db';
import { createProject } from '@/test/factories';
import { callRoute } from '@/test/route';
import { mintToolToken, resolveToolToken } from '@/lib/agent/claude-code/tool-token';
import { mintLlmProxyToken, resolveLlmProxyToken } from '@/lib/agent/llm-proxy/token';
import { setTurnRecord } from '@/lib/agent/claude-code/turn-registry';
import { turnEventFile } from '@/lib/agent/claude-code/bridge-control';
import { createThread } from '@/lib/agent/threads';
import { getCodexSessionId } from '@/lib/agent/codex/session-store';

const local = vi.hoisted(() => ({ current: null as null | import('@/test/local-sandbox').LocalSandbox }));
vi.mock('@/lib/vercel-sandbox', () => ({
  getOrCreatePersistentSandbox: async () => local.current!.sandbox,
}));

setupTestDb();

const OWNER = 'user_owner';
const FIXTURE = path.resolve(__dirname, '../../../../../lib/agent/__fixtures__/codex-resume-steer.ndjson');

beforeEach(() => {
  local.current?.cleanup();
  local.current = createLocalSandbox();
});

describe('POST /api/internal/agent/turn-finished', () => {
  test("saves a Codex turn, keeps its session, and revokes the turn's tokens", async () => {
    const project = await createProject({ userId: OWNER });
    const thread = await createThread(project, OWNER);
    const turnId = 'turn-codex-1';
    const toolToken = await mintToolToken({
      userId: OWNER, projectId: project.id, threadId: thread.id, turnId, backend: 'codex', segmentId: thread.currentSegmentId ?? undefined,
    });
    const llmProxyToken = await mintLlmProxyToken({
      userId: OWNER, projectId: project.id, turnId, provider: 'codex', credMode: 'oauth', modelId: 'gpt-6-luna', modelAllowlist: ['gpt-6-luna'],
    });
    const eventFile = turnEventFile(turnId);
    fs.mkdirSync(path.dirname(local.current!.local(eventFile)), { recursive: true });
    fs.copyFileSync(FIXTURE, local.current!.local(eventFile));
    await setTurnRecord(project.id, { turnId, threadId: thread.id, userId: OWNER, backend: 'codex', eventFile, startedAt: Date.now(), toolToken, llmProxyToken });

    const { POST } = await import('./route');
    const res = await callRoute(POST, { method: 'POST', headers: { authorization: `Bearer ${toolToken}` }, body: {} });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, saved: true });

    expect(await getCodexSessionId(thread.id)).toBe('01a2288d-9dbc-7a12-acee-268d30c8160b');
    expect(await resolveLlmProxyToken(llmProxyToken)).toBeNull();
    expect(await resolveToolToken(toolToken)).toBeNull();
  });
});
