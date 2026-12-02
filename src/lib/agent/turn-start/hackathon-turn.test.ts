/**
 * Starting a turn on a hackathon's lineup entry. The sandbox is stubbed; what
 * is checked is everything the server hands it: which agent runs, where that
 * agent is pointed, and what the turn's proxy token is allowed to do. The
 * contestant here has no credentials and no plan: none are needed.
 */
import type { UIMessage } from 'ai';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { hackathonEvents, usageRecords } from '@/db/schema';
import { resolveLlmProxyToken } from '@/lib/agent/llm-proxy/token';
import { createThread } from '@/lib/agent/threads';
import { tagProjectIfInHackathon } from '@/lib/hackathon/store';
import { hackathonPrincipal } from '@/lib/hackathon/turn';
import { setUserCredentials } from '@/lib/user-credentials';
import { currentTestDb, setupTestDb } from '@/test/db';
import { createProject } from '@/test/factories';
import { addModel, control, joinAs, startedHackathon } from '@/test/hackathon';
import { readJson } from '@/test/route';
import { startAgentTurn } from './index';

vi.hoisted(() => {
  process.env.PANEL_ADMIN_USER_IDS = 'admin_1';
  process.env.SESSION_COOKIE_SECRET ??= 'test-session-cookie-secret-at-least-32-chars';
  process.env.OPENAI_API_KEY = 'sk-openai-PLATFORM-SECRET';
  process.env.ANTHROPIC_API_KEY = 'sk-ant-PLATFORM-SECRET';
});

/** What the starter did to the (stubbed) sandbox. */
const sandbox = vi.hoisted(() => ({
  files: [] as { path: string; content: string }[],
  commands: [] as { cmd: string; args?: string[]; env?: Record<string, string> }[],
}));

vi.mock('@/lib/vercel-sandbox', () => ({
  getOrCreatePersistentSandbox: async () => ({
    runCommand: async (opts: { cmd: string; args?: string[]; env?: Record<string, string> }) => {
      sandbox.commands.push(opts);
      return { exitCode: 0, stdout: async () => '', stderr: async () => '', logs: async function* () {} };
    },
    writeFiles: async (files: { path: string; content: Buffer }[]) => {
      for (const f of files) sandbox.files.push({ path: f.path, content: f.content.toString('utf8') });
    },
  }),
}));
vi.mock('@/lib/agent/claude-code/setup', () => ({
  ensureClaudeInstalled: async () => ({ ok: true }),
  writeBridgeScript: async () => {},
  resolveSandboxPaths: async () => ({ bridgePath: '/home/bridge-claude.mjs' }),
}));
vi.mock('@/lib/agent/codex/setup', () => ({
  ensureCodexInstalled: async () => ({ ok: true }),
  writeCodexScripts: async () => {},
  resolveCodexPaths: async () => ({ binPath: '/home/codex', codexHome: '/home/.codex', bridgePath: '/home/bridge-codex.mjs', mcpScriptPath: '/home/mcp.mjs' }),
}));
vi.mock('@/lib/agent/opencode/setup', () => ({
  ensureOpenCodeInstalled: async () => ({ ok: true }),
  writeOpenCodeAuth: async () => {},
  writeOpenCodeScripts: async () => {},
  writeOpenCodeAppendPrompt: async () => '/home/append.md',
  resolveOpenCodePaths: async () => ({ binPath: '/home/opencode', bridgePath: '/home/bridge-opencode.mjs', mcpScriptPath: '/home/mcp.mjs' }),
  removeLegacyOpenCodeCodexAuth: async () => 'absent',
}));
vi.mock('@/lib/native/agent-push', () => ({ wantsProgressBeacon: async () => false }));

setupTestDb();
beforeEach(() => {
  sandbox.files.length = 0;
  sandbox.commands.length = 0;
});

const ORIGIN = 'https://app.test';
const PROXY = `${ORIGIN}/api/internal/llm-proxy`;
const messages = [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Build a habit tracker' }] }] as UIMessage[];

async function turnOn(model: Record<string, unknown>, opts: { threadModel?: (modelId: string) => string } = {}) {
  const h = await startedHackathon();
  const modelId = await addModel(h.id, model);
  await joinAs(h, 'u1');
  const project = await createProject({ userId: 'u1' });
  await tagProjectIfInHackathon(project.id, 'u1', project.name);
  const thread = await createThread(project, 'u1', opts.threadModel?.(modelId));
  const start = (preferred: 'opencode' | 'codex' | 'claude-code' = 'opencode') =>
    startAgentTurn(preferred, { userId: 'u1', projectId: project.id, platform: 'sandboxed-web', messages, project, thread, origin: ORIGIN });
  return { h, modelId, project, thread, start };
}

/** The parts of a bridge config these tests read (each agent fills in its own subset). */
interface BridgeConfig {
  prompt?: string;
  effort?: string;
  model?: string | { providerID: string; modelID: string; declaration?: Record<string, unknown> };
  context?: { provider: string; billing: string };
  provider: { id?: string; npm?: string; baseURL: string; apiKey: string; token: string };
}

/** The bridge's config file and the environment it was launched with. */
function launched() {
  const config = sandbox.files.find((f) => /config-.*\.json$/.test(f.path));
  const bridge = sandbox.commands.find((c) => c.cmd === 'node');
  if (!config) throw new Error('the starter wrote no bridge config');
  return { config: JSON.parse(config.content) as BridgeConfig, bridge };
}

describe('a hackathon turn', () => {
  test('OpenCode on a Botflow key: pointed at the proxy with a token that only this entry can use', async () => {
    const { h, modelId, start, project } = await turnOn({ baseModelId: 'gpt-6-luna' });
    const result = await start();
    expect(result.ok).toBe(true);

    const { config, bridge } = launched();
    expect(bridge?.args).toEqual(['/home/bridge-opencode.mjs']);
    expect(config.model).toMatchObject({ providerID: 'openai', modelID: 'gpt-6-luna' });
    expect(config.provider).toMatchObject({ id: 'openai', baseURL: `${PROXY}/openai/v1` });
    expect(config.context).toEqual({ provider: 'Hackathon Luna', billing: 'hackathon' });
    expect(config.prompt).toContain('Build a habit tracker');

    const token = config.provider.apiKey as string;
    expect(token).toMatch(/^bfap_/);
    expect(await resolveLlmProxyToken(token)).toMatchObject({
      userId: 'u1',
      projectId: project.id,
      provider: 'openai',
      credMode: 'hackathon',
      modelAllowlist: ['gpt-6-luna'],
      hackathon: { hackathonId: h.id, modelId, harness: 'opencode' },
    });
    // Nothing that is a real credential went into the sandbox.
    const everything = JSON.stringify({ files: sandbox.files, commands: sandbox.commands });
    expect(everything).not.toContain('sk-openai-PLATFORM-SECRET');

    // The turn is on the hackathon's feed, and not on the contestant's usage.
    expect(await currentTestDb().select().from(usageRecords)).toEqual([]);
    const events = await vi.waitFor(async () => {
      const rows = await currentTestDb().select().from(hackathonEvents);
      const turn = rows.find((e) => e.type === 'turn_started');
      expect(turn).toBeTruthy();
      return turn!;
    });
    expect(events.data).toMatchObject({ projectId: project.id, model: 'Hackathon Luna', prompt: 'Build a habit tracker' });
  });

  test('OpenCode on a custom endpoint: declared with the OpenAI-compatible adapter', async () => {
    const { start } = await turnOn({
      label: 'Local Qwen',
      source: 'endpoint',
      baseModelId: null,
      apiModelId: 'qwen3-coder',
      endpointBaseUrl: 'http://localhost:11434/v1',
      endpointApiKey: 'sk-endpoint-SECRET',
      contextTokens: 64_000,
      supportsImages: false,
    });
    expect((await start()).ok).toBe(true);
    const { config } = launched();
    expect(config.model).toMatchObject({
      providerID: 'hackathon',
      modelID: 'qwen3-coder',
      declaration: { name: 'Local Qwen', attachment: false, tool_call: true, limit: { context: 64_000 } },
    });
    expect(config.provider).toMatchObject({ id: 'hackathon', npm: '@ai-sdk/openai-compatible', baseURL: `${PROXY}/custom` });
    expect(JSON.stringify(sandbox)).not.toContain('sk-endpoint-SECRET');
    expect(JSON.stringify(sandbox)).not.toContain('11434');
  });

  test("the entry's agent runs it, whichever endpoint the browser called", async () => {
    const { h, start } = await turnOn({ label: 'Free: Hackathon GPT 6.2 Sol med', source: 'chatgpt-plan', harness: 'codex', baseModelId: 'gpt-6.2-sol', effort: 'medium' });
    // No plan connected yet: refused before anything touches the sandbox.
    const refused = await start('opencode');
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(await readJson(refused.response)).toMatchObject({ reason: 'hackathon_model_unavailable' });
    expect(sandbox.commands).toEqual([]);

    await setUserCredentials(hackathonPrincipal(h.id), { codexOAuthAccessToken: 'HK-CHATGPT' });
    expect((await start('opencode')).ok).toBe(true);
    const { config, bridge } = launched();
    expect(bridge?.args).toEqual(['/home/bridge-codex.mjs']);
    expect(config).toMatchObject({ model: 'gpt-6.2-sol', provider: { baseURL: `${PROXY}/codex` }, context: { billing: 'hackathon' } });
    expect(await resolveLlmProxyToken(config.provider.token)).toMatchObject({ provider: 'codex', credMode: 'hackathon', hackathon: { harness: 'codex' } });
    expect(JSON.stringify(sandbox)).not.toContain('HK-CHATGPT');
  });

  test('Codex on a Botflow OpenAI key talks to the Responses endpoint through the proxy', async () => {
    const { start } = await turnOn({ harness: 'codex', baseModelId: 'gpt-6.2-sol' });
    expect((await start('codex')).ok).toBe(true);
    const { config } = launched();
    expect(config.provider.baseURL).toBe(`${PROXY}/openai/v1`);
    expect(await resolveLlmProxyToken(config.provider.token)).toMatchObject({ provider: 'openai', credMode: 'hackathon' });
  });

  test("Claude Code on the hackathon's Claude plan presents the token as a plan sign-in", async () => {
    const { h, start } = await turnOn({ label: 'Free Claude', source: 'claude-plan', harness: 'claude-code', baseModelId: 'claude-sonnet-5-5', effort: 'high' });
    await setUserCredentials(hackathonPrincipal(h.id), { claudeOAuthAccessToken: 'HK-CLAUDE' });
    expect((await start('opencode')).ok).toBe(true);
    const { config, bridge } = launched();
    expect(bridge?.args).toEqual(['/home/bridge-claude.mjs']);
    expect(config).toMatchObject({ model: 'claude-sonnet-5-5', effort: 'high', context: { provider: 'Free Claude', billing: 'hackathon' } });
    expect(bridge?.env?.ANTHROPIC_BASE_URL).toBe(`${PROXY}/anthropic`);
    expect(bridge?.env?.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^bfap_/);
    expect(bridge?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(await resolveLlmProxyToken(bridge!.env!.CLAUDE_CODE_OAUTH_TOKEN)).toMatchObject({ provider: 'anthropic', credMode: 'hackathon' });
    expect(JSON.stringify(sandbox)).not.toContain('HK-CLAUDE');
  });

  test('Claude Code on an endpoint or a Botflow key presents the token as an API key', async () => {
    const { start } = await turnOn({ label: 'Gateway', source: 'endpoint', harness: 'claude-code', baseModelId: null, apiModelId: 'my-claude', endpointBaseUrl: 'https://gw.test' });
    expect((await start('claude-code')).ok).toBe(true);
    const { config, bridge } = launched();
    expect(config.model).toBe('my-claude');
    expect(bridge?.env?.ANTHROPIC_BASE_URL).toBe(`${PROXY}/custom`);
    expect(bridge?.env?.ANTHROPIC_API_KEY).toMatch(/^bfap_/);
    expect(bridge?.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  test('paused: refused with the reason, and the sandbox is left alone', async () => {
    const { h, start } = await turnOn({});
    await control(h.id, { action: 'pause' });
    const result = await start();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.status).toBe(422);
      expect(await readJson(result.response)).toMatchObject({ reason: 'hackathon_paused', error: expect.stringMatching(/paused/) });
    }
    expect(sandbox.commands).toEqual([]);
  });
});

describe('everything else is unchanged', () => {
  test('a project outside a hackathon runs the ordinary way, on the user\'s own account', async () => {
    const h = await startedHackathon();
    await addModel(h.id);
    await joinAs(h, 'u1');
    const project = await createProject({ userId: 'u1' }); // not tagged: created before, or elsewhere
    const thread = await createThread(project, 'u1');
    const result = await startAgentTurn('opencode', { userId: 'u1', projectId: project.id, platform: 'sandboxed-web', messages, project, thread, origin: ORIGIN });
    expect(result.ok).toBe(true);
    const { config } = launched();
    expect(await resolveLlmProxyToken(config.provider.apiKey)).toMatchObject({ credMode: 'platform', provider: 'openai' });
    expect((await resolveLlmProxyToken(config.provider.apiKey))?.hackathon).toBeUndefined();
    // The ordinary turn marker on the user's usage.
    await vi.waitFor(async () => expect(await currentTestDb().select().from(usageRecords)).toHaveLength(1));
  });

  test('after the hackathon ends, its projects are ordinary projects', async () => {
    const { h, start } = await turnOn({});
    await control(h.id, { action: 'end' });
    expect((await start()).ok).toBe(true);
    const { config } = launched();
    // The thread still says "hackathon default"; it now runs the default Botflow model on the user's credits.
    expect(config.model).toMatchObject({ providerID: 'openai', modelID: 'gpt-6-luna' });
    expect(await resolveLlmProxyToken(config.provider.apiKey)).toMatchObject({ credMode: 'platform' });
  });
});
