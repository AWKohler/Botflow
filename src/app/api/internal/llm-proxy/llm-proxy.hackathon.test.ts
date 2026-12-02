/**
 * The LLM proxy serving a hackathon's lineup entry: the entry as it is at
 * request time decides the model, the credential, the upstream and the
 * budget; usage goes to the hackathon's ledger and never to the contestant.
 */
import { http, HttpResponse } from 'msw';
import { describe, expect, test, vi } from 'vitest';
import { hackathonUsage, usageRecords } from '@/db/schema';
import { mintLlmProxyToken, type LlmProxyBinding } from '@/lib/agent/llm-proxy/token';
import { updateHackathon, updateModel, updateParticipant, saveRelay } from '@/lib/hackathon/admin-actions';
import { hackathonPrincipal } from '@/lib/hackathon/turn';
import { setUserCredentials } from '@/lib/user-credentials';
import { createUser } from '@/test/auth';
import { currentTestDb, setupTestDb } from '@/test/db';
import { addModel, control, joinAs, startedHackathon, type TestHackathon } from '@/test/hackathon';
import { server } from '@/test/network';
import { fakeRedis } from '@/test/redis-fake';
import { callRoute, readJson } from '@/test/route';
import { POST } from './[provider]/[...path]/route';

vi.hoisted(() => {
  process.env.ANTHROPIC_API_KEY = 'sk-ant-PLATFORM-SECRET';
  process.env.OPENAI_API_KEY = 'sk-openai-PLATFORM-SECRET';
  process.env.PANEL_ADMIN_USER_IDS = 'admin_1';
  process.env.SESSION_COOKIE_SECRET ??= 'test-session-cookie-secret-at-least-32-chars';
});

setupTestDb();

const USER = 'u1';
const PROJECT = '00000000-0000-4000-8000-0000000000aa';

type Upstream = { url: string; headers: Headers; body: Record<string, unknown> | null };

/** Record what reaches `pattern` and answer like the given API. */
function mockUpstream(pattern: string, kind: 'anthropic' | 'chat' | 'responses', opts: { status?: number; model?: string } = {}) {
  const calls: Upstream[] = [];
  server.use(
    http.post(pattern, async ({ request }) => {
      const text = await request.text();
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      calls.push({ url: request.url, headers: request.headers, body });
      if (opts.status && opts.status >= 400) return HttpResponse.json({ error: { message: 'nope' } }, { status: opts.status });
      const model = opts.model ?? (body?.model as string);
      if (kind === 'anthropic') {
        return HttpResponse.json({ id: 'msg_1', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1_000, output_tokens: 200 } });
      }
      if (kind === 'responses') {
        return HttpResponse.json({ id: 'resp_1', object: 'response', model, output: [], usage: { input_tokens: 1_000, output_tokens: 200, input_tokens_details: { cached_tokens: 0 } } });
      }
      return HttpResponse.json({ id: 'c1', object: 'chat.completion', model, choices: [{ message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 1_000, completion_tokens: 200 } });
    }),
  );
  return calls;
}

interface Setup {
  h: TestHackathon;
  modelId: string;
}

async function setup(model: Record<string, unknown>): Promise<Setup> {
  const h = await startedHackathon();
  const modelId = await addModel(h.id, model);
  await joinAs(h, USER);
  return { h, modelId };
}

function token(s: Setup, overrides: Partial<LlmProxyBinding> & Pick<LlmProxyBinding, 'provider' | 'modelAllowlist'>, harness: 'claude-code' | 'opencode' | 'codex') {
  return mintLlmProxyToken({
    userId: USER,
    projectId: PROJECT,
    turnId: 'turn_1',
    credMode: 'hackathon',
    modelId: 'gpt-6-luna',
    hackathon: { hackathonId: s.h.id, modelId: s.modelId, harness },
    ...overrides,
  } as LlmProxyBinding);
}

async function call(provider: string, path: string[], tok: string, body: unknown) {
  return callRoute(POST as never, {
    method: 'POST',
    path: `/api/internal/llm-proxy/${provider}/${path.join('/')}`,
    params: { provider, path },
    body,
    headers: { authorization: `Bearer ${tok}` },
  });
}

/** Settlement runs after the response is handed back. */
async function settled() {
  await new Promise((r) => setTimeout(r, 30));
}

const CLAUDE = 'claude-sonnet-5-5';
const messages = [{ role: 'user', content: 'hi' }];

describe('a Botflow-key entry', () => {
  test("is served on Botflow's key, billed to the hackathon and never to the contestant", async () => {
    const s = await setup({ label: 'Hackathon Sonnet', baseModelId: CLAUDE });
    const calls = mockUpstream('https://api.anthropic.com/*', 'anthropic');
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');

    const res = await call('anthropic', ['v1', 'messages'], tok, { model: CLAUDE, max_tokens: 100, messages });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get('x-api-key')).toBe('sk-ant-PLATFORM-SECRET');
    expect(calls[0].headers.get('authorization')).toBeNull(); // the sandbox's token never goes upstream
    await settled();

    const ledger = await currentTestDb().select().from(hackathonUsage);
    expect(ledger).toHaveLength(1);
    // 1,000 in at $2/M + 200 out at $10/M = $0.004.
    expect(ledger[0]).toMatchObject({ hackathonId: s.h.id, userId: USER, modelId: s.modelId, funding: 'api', requests: 1, tokensIn: 1_000, tokensOut: 200, costMicros: 4_000 });
    // Nothing on the contestant's own account: no usage row, no credits moved.
    expect(await currentTestDb().select().from(usageRecords)).toEqual([]);
    expect((await fakeRedis.keys('wcred:*')).length + (await fakeRedis.keys('mcred:*')).length).toBe(0);
    // The running totals budgets are checked against hold the real cost.
    expect(Number(await fakeRedis.get(`hk:spend:${s.h.id}:real`))).toBe(4_000);
    expect(Number(await fakeRedis.get(`hk:spend:${s.h.id}:u:${USER}`))).toBe(4_000);
  });

  test('an upstream error costs nothing and leaves nothing reserved', async () => {
    const s = await setup({ baseModelId: CLAUDE });
    mockUpstream('https://api.anthropic.com/*', 'anthropic', { status: 500 });
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');
    // 5xx is retried twice before it is passed on.
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
    const res = await call('anthropic', ['v1', 'messages'], tok, { model: CLAUDE, max_tokens: 100, messages });
    vi.useRealTimers();
    expect(res.status).toBe(500);
    await settled();
    expect(await currentTestDb().select().from(hackathonUsage)).toEqual([]);
    expect(Number(await fakeRedis.get(`hk:spend:${s.h.id}:real`))).toBe(0);
  });
});

describe('the admin changes things mid-turn', () => {
  async function running() {
    const s = await setup({ baseModelId: CLAUDE });
    const calls = mockUpstream('https://api.anthropic.com/*', 'anthropic');
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');
    const send = () => call('anthropic', ['v1', 'messages'], tok, { model: CLAUDE, max_tokens: 100, messages });
    return { s, calls, send };
  }
  const message = async (res: Response) => (await readJson<{ error: { message: string } }>(res)).error.message;

  test('switched off → refused in words, nothing forwarded', async () => {
    const { s, calls, send } = await running();
    expect((await send()).status).toBe(200);
    await updateModel(s.h.id, s.modelId, { enabled: false });
    const res = await send();
    expect(res.status).toBe(403);
    expect(await message(res)).toBe('Hackathon: The organizer switched this model off. Pick another model and send your message again.');
    expect(calls).toHaveLength(1);
  });

  test('paused, ended, and a removed contestant are all cut off', async () => {
    const { s, calls, send } = await running();
    await control(s.h.id, { action: 'pause' });
    expect(await message(await send())).toMatch(/^Hackathon: The hackathon is paused/);
    await control(s.h.id, { action: 'resume' });
    expect((await send()).status).toBe(200);

    const [p] = await currentTestDb().query.hackathonParticipants.findMany();
    await updateParticipant(s.h.id, p.id, { status: 'removed' });
    expect(await message(await send())).toMatch(/no longer in this hackathon/);
    await updateParticipant(s.h.id, p.id, { status: 'active' });

    await control(s.h.id, { action: 'end' });
    const over = await send();
    expect(over.status).toBe(403);
    expect(await message(over)).toMatch(/^Hackathon: The hackathon is over/);
    // Only the request sent while it was running reached the provider.
    expect(calls).toHaveLength(1);
  });

  test('hot swap behind the same agent: the request is rewritten to the new model', async () => {
    const { s, calls, send } = await running();
    await updateModel(s.h.id, s.modelId, { baseModelId: 'claude-opus-5-5' });
    expect((await send()).status).toBe(200);
    expect(calls[0].body?.model).toBe('claude-opus-5-5');
    await settled();
    // …and priced as what actually served it ($4/M in, $20/M out).
    expect((await currentTestDb().select().from(hackathonUsage))[0].costMicros).toBe(8_000);
  });

  test('a swap to a different agent or provider ends the turn with an explanation', async () => {
    const { s, calls, send } = await running();
    await updateModel(s.h.id, s.modelId, { baseModelId: 'gpt-6.2-sol' });
    const res = await send();
    expect(res.status).toBe(409);
    expect(await message(res)).toMatch(/changed how .* is served\. Send your message again/);
    expect(calls).toHaveLength(0);
  });

  test('another model than the turn\'s is refused (OpenCode and Codex only ever use the one)', async () => {
    const { calls, s } = await running();
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');
    const res = await call('anthropic', ['v1', 'messages'], tok, { model: 'claude-fable-5-2', max_tokens: 100, messages });
    expect(res.status).toBe(403);
    expect(calls).toHaveLength(0);
  });
});

describe('budgets', () => {
  test("an entry's cap stops the next request once it is used up, in the provider's error shape", async () => {
    const s = await setup({ baseModelId: CLAUDE, budgetUsd: 0.005 });
    const calls = mockUpstream('https://api.anthropic.com/*', 'anthropic');
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');
    const send = () => call('anthropic', ['v1', 'messages'], tok, { model: CLAUDE, max_tokens: 100, messages });

    expect((await send()).status).toBe(200); // $0.004 of $0.005
    await settled();
    expect((await send()).status).toBe(200); // started inside the budget: let through
    await settled();
    const res = await send();
    expect(res.status).toBe(402);
    const body = await readJson<{ type: string; error: { message: string } }>(res);
    expect(body.type).toBe('error');
    expect(body.error.message).toBe("Hackathon: The hackathon's budget for Hackathon Luna is used up. Pick another model.");
    expect(calls).toHaveLength(2);
    // A refusal reserves nothing.
    expect(Number(await fakeRedis.get(`hk:spend:${s.h.id}:m:${s.modelId}`))).toBe(8_000);
  });

  test('a contestant\'s own cap (their own, else the hackathon default) counts real money only', async () => {
    const s = await setup({ baseModelId: CLAUDE });
    await updateHackathon(s.h.id, { settings: { perUserBudgetUsd: 0.003 } });
    mockUpstream('https://api.anthropic.com/*', 'anthropic');
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'opencode');
    const send = () => call('anthropic', ['v1', 'messages'], tok, { model: CLAUDE, max_tokens: 100, messages });
    expect((await send()).status).toBe(200);
    await settled();
    const blocked = await send();
    expect(blocked.status).toBe(402);
    expect((await readJson<{ error: { message: string } }>(blocked)).error.message).toMatch(/You've used your model budget/);

    // The organizer raises this contestant's own budget: they can go on.
    const [p] = await currentTestDb().query.hackathonParticipants.findMany();
    await updateParticipant(s.h.id, p.id, { budgetUsd: 1 });
    expect((await send()).status).toBe(200);
  });
});

describe("a plan-backed entry", () => {
  test("uses the hackathon's Claude sign-in, never the contestant's, and counts as covered by the plan", async () => {
    await createUser({ id: USER, privateMetadata: { claudeOAuthAccessToken: 'CONTESTANT-OWN-TOKEN', anthropicApiKey: 'sk-ant-CONTESTANT' } });
    const s = await setup({ label: 'Free Claude', source: 'claude-plan', harness: 'claude-code', baseModelId: CLAUDE, effort: 'high' });
    await setUserCredentials(hackathonPrincipal(s.h.id), { claudeOAuthAccessToken: 'HACKATHON-PLAN-TOKEN' });
    await updateHackathon(s.h.id, { settings: { totalBudgetUsd: 0.000001 } }); // a real-money cap that plan usage must not hit
    const calls = mockUpstream('https://api.anthropic.com/*', 'anthropic');
    const tok = await token(s, { provider: 'anthropic', modelAllowlist: [CLAUDE] }, 'claude-code');

    const send = (model: string) => call('anthropic', ['v1', 'messages'], tok, { model, max_tokens: 100, messages, output_config: { effort: 'low' } });
    expect((await send(CLAUDE)).status).toBe(200);
    expect(calls[0].headers.get('authorization')).toBe('Bearer HACKATHON-PLAN-TOKEN');
    expect(calls[0].headers.get('x-api-key')).toBeNull();
    // The entry's effort is pinned over what the agent asked for.
    expect(calls[0].body?.output_config).toEqual({ effort: 'high' });

    // Claude Code's own small background requests go through as asked.
    expect((await send('claude-haiku-4-5')).status).toBe(200);
    expect(calls[1].body?.model).toBe('claude-haiku-4-5');
    await settled();

    const ledger = await currentTestDb().select().from(hackathonUsage);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ funding: 'plan', requests: 2 });
    expect(Number(await fakeRedis.get(`hk:spend:${s.h.id}:real`) ?? 0)).toBe(0);
  });

  test("ChatGPT plan: the hackathon's token and account, on the Codex endpoint only", async () => {
    const s = await setup({ label: 'Free: Hackathon GPT 6.2 Sol med', source: 'chatgpt-plan', harness: 'codex', baseModelId: 'gpt-6.2-sol', effort: 'medium' });
    await setUserCredentials(hackathonPrincipal(s.h.id), { codexOAuthAccessToken: 'HK-CHATGPT', codexOAuthAccountId: 'acct_hk', codexOAuthExpiresAt: Date.now() + 3_600_000 });
    const calls = mockUpstream('https://chatgpt.com/backend-api/codex/*', 'responses');
    const tok = await token(s, { provider: 'codex', modelAllowlist: ['gpt-6.2-sol'] }, 'codex');

    const res = await call('codex', ['responses'], tok, { model: 'gpt-6.2-sol', input: 'hi', stream: false });
    expect(res.status).toBe(200);
    expect(calls[0].headers.get('authorization')).toBe('Bearer HK-CHATGPT');
    expect(calls[0].headers.get('chatgpt-account-id')).toBe('acct_hk');
    expect(calls[0].body?.reasoning).toEqual({ effort: 'medium' });
    await settled();
    expect((await currentTestDb().select().from(hackathonUsage))[0]).toMatchObject({ funding: 'plan', tokensIn: 1_000 });

    // No sign-in connected → a plain sentence, not a credentials error about the contestant.
    await setUserCredentials(hackathonPrincipal(s.h.id), { codexOAuthAccessToken: null });
    const gone = await call('codex', ['responses'], tok, { model: 'gpt-6.2-sol', input: 'hi' });
    expect(gone.status).toBe(401);
    expect((await readJson<{ error: { message: string } }>(gone)).error.message).toMatch(/^Hackathon: Free: Hackathon GPT 6\.2 Sol med isn't available right now/);
  });
});

describe('a custom endpoint', () => {
  const endpoint = {
    label: 'Local Qwen',
    source: 'endpoint',
    baseModelId: null,
    apiModelId: 'qwen3-coder',
    endpointBaseUrl: 'https://llm.example.test/v1',
    endpointApiKey: 'sk-endpoint-SECRET',
    priceInput: 1,
    priceOutput: 5,
  };

  test('OpenCode: chat completions go to the admin\'s server with its key, as the one model it serves', async () => {
    const s = await setup({ ...endpoint, harness: 'opencode' });
    const calls = mockUpstream('https://llm.example.test/*', 'chat');
    const tok = await token(s, { provider: 'custom', modelAllowlist: ['qwen3-coder'] }, 'opencode');

    const res = await call('custom', ['chat', 'completions'], tok, { model: 'something-else', messages, stream: false });
    expect(res.status).toBe(200);
    expect(calls[0].url).toBe('https://llm.example.test/v1/chat/completions');
    expect(calls[0].headers.get('authorization')).toBe('Bearer sk-endpoint-SECRET');
    expect(calls[0].body?.model).toBe('qwen3-coder');
    await settled();
    // Priced with the admin's own prices: 1,000 × $1/M + 200 × $5/M.
    expect((await currentTestDb().select().from(hackathonUsage))[0]).toMatchObject({ funding: 'api', costMicros: 2_000 });
  });

  test('Claude Code and Codex reach it on their own paths; errors come back in that agent\'s dialect', async () => {
    const claude = await setup({ ...endpoint, harness: 'claude-code', endpointBaseUrl: 'https://llm.example.test' });
    const calls = mockUpstream('https://llm.example.test/*', 'anthropic');
    const tok = await token(claude, { provider: 'custom', modelAllowlist: ['qwen3-coder'] }, 'claude-code');
    expect((await call('custom', ['v1', 'messages'], tok, { model: 'claude-haiku-4-5', max_tokens: 10, messages })).status).toBe(200);
    expect(calls[0].url).toBe('https://llm.example.test/v1/messages');
    expect(calls[0].headers.get('x-api-key')).toBe('sk-endpoint-SECRET');
    expect(calls[0].body?.model).toBe('qwen3-coder'); // even the agent's helper models

    await updateModel(claude.h.id, claude.modelId, { enabled: false });
    const refused = await call('custom', ['v1', 'messages'], tok, { model: 'x', max_tokens: 10, messages });
    expect(await readJson(refused)).toMatchObject({ type: 'error', error: { type: 'invalid_request_error' } });

    // A path no agent uses is not proxied at all.
    expect((await call('custom', ['v1', 'files'], tok, {})).status).toBe(404);
  });

  test("only a hackathon model's token may use it", async () => {
    await createUser({ id: USER });
    const calls = mockUpstream('https://llm.example.test/*', 'chat');
    const personal = await mintLlmProxyToken({
      userId: USER,
      projectId: PROJECT,
      turnId: 't',
      provider: 'custom',
      credMode: 'byok',
      modelId: 'gpt-6-luna',
      modelAllowlist: ['x'],
    } as LlmProxyBinding);
    expect((await call('custom', ['chat', 'completions'], personal, { model: 'x', messages })).status).toBe(401);
    expect(calls).toHaveLength(0);
  });

  test("through the admin's computer: the request goes to the relay, which is told where to send it", async () => {
    const s = await setup({ ...endpoint, harness: 'opencode', endpointBaseUrl: 'http://localhost:11434/v1', viaRelay: true });
    const saved = await saveRelay(s.h.id, { url: 'https://mac.tail.test' });
    const secret = saved.ok ? saved.value.secret : null;
    expect(secret).toMatch(/^bfrelay_/);
    const calls = mockUpstream('https://mac.tail.test/relay', 'chat');
    const tok = await token(s, { provider: 'custom', modelAllowlist: ['qwen3-coder'] }, 'opencode');

    const res = await call('custom', ['chat', 'completions'], tok, { model: 'qwen3-coder', messages });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].headers.get('x-botflow-relay-target')).toBe('http://localhost:11434/v1/chat/completions');
    expect(calls[0].headers.get('x-botflow-relay-secret')).toBe(secret);
    expect(calls[0].headers.get('authorization')).toBe('Bearer sk-endpoint-SECRET');

    // The relay taken away while an entry still wants it: refused, not sent direct.
    await saveRelay(s.h.id, { url: null });
    expect((await call('custom', ['chat', 'completions'], tok, { model: 'qwen3-coder', messages })).status).toBe(401);
    expect(calls).toHaveLength(1);
  });
});
