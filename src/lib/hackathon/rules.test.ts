/**
 * The pure hackathon rules both the browser and the server run: the clock,
 * which model a thread runs, and what a lineup entry may be made of.
 */
import { describe, expect, test } from 'vitest';
import {
  effectiveStatus,
  formatCountdown,
  formatJoinCode,
  hackathonClock,
  harnessesFor,
  normalizeJoinCode,
  parseHackathonModelRef,
  selectHackathonModel,
  validateHackathonModelInput,
  type HackathonModelInput,
  type HackathonModelPublic,
} from './shared';
import { failureFromText, hackathonErrorText } from '@/lib/agent/failures';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const MIN = 60_000;

describe('clock', () => {
  const live = { status: 'live', durationMinutes: 120, startedAt: NOW - 30 * MIN, endsAt: NOW + 90 * MIN, pausedRemainingMs: null };

  test('a live hackathon counts down and reports its progress', () => {
    const clock = hackathonClock(live, NOW);
    expect(clock).toMatchObject({ status: 'live', running: true, remainingMs: 90 * MIN, totalMs: 120 * MIN });
    expect(clock.progress).toBeCloseTo(0.25);
  });

  test('a live hackathon past its end reads as ended, with nothing having flipped it', () => {
    expect(effectiveStatus(live, NOW + 91 * MIN)).toBe('ended');
    expect(hackathonClock(live, NOW + 91 * MIN)).toMatchObject({ status: 'ended', remainingMs: 0, progress: 1, running: false });
  });

  test('paused freezes the time left; the lobby shows the whole window', () => {
    const paused = { ...live, status: 'paused', pausedRemainingMs: 40 * MIN };
    expect(hackathonClock(paused, NOW + 500 * MIN)).toMatchObject({ status: 'paused', remainingMs: 40 * MIN, running: false });
    const lobby = { status: 'open', durationMinutes: 120, startedAt: null, endsAt: null, pausedRemainingMs: null };
    expect(hackathonClock(lobby, NOW)).toMatchObject({ status: 'open', remainingMs: 120 * MIN, progress: 0 });
  });

  test('accepts dates as Date, ISO string or epoch ms; an unknown status is a draft', () => {
    expect(effectiveStatus({ status: 'live', endsAt: new Date(NOW - 1) }, NOW)).toBe('ended');
    expect(effectiveStatus({ status: 'live', endsAt: new Date(NOW + 1).toISOString() }, NOW)).toBe('live');
    expect(effectiveStatus({ status: 'nonsense', endsAt: null }, NOW)).toBe('draft');
  });

  test('countdown text', () => {
    expect(formatCountdown(2 * 3600_000 + 5 * MIN + 9_000)).toBe('2:05:09');
    expect(formatCountdown(5 * MIN + 9_000)).toBe('05:09');
    expect(formatCountdown(400)).toBe('00:01'); // a started second still shows
    expect(formatCountdown(-5)).toBe('00:00');
  });
});

describe('join codes', () => {
  test('typed any way, a code normalizes to the same six characters', () => {
    expect(normalizeJoinCode(' k7m-2qx ')).toBe('K7M2QX');
    expect(normalizeJoinCode('K7M 2QX')).toBe('K7M2QX');
    expect(formatJoinCode('k7m2qx')).toBe('K7M-2QX');
  });
});

const entry = (id: string, over: Partial<HackathonModelPublic> = {}): HackathonModelPublic => ({
  id,
  label: id,
  glyph: null,
  description: null,
  harness: 'opencode',
  supportsImages: true,
  contextTokens: 100_000,
  exhausted: false,
  ...over,
});
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

describe('which model a thread runs', () => {
  const models = [entry(A), entry(B), entry(C)];

  test('its own entry while that entry is on', () => {
    const picked = selectHackathonModel({ stored: `hk:${B}`, models, defaultModelId: A, allowPersonalModels: false });
    expect(picked).toMatchObject({ kind: 'hackathon', model: { id: B }, fellBack: false });
  });

  test('the default when its entry was switched off, so the thread is never stranded', () => {
    const picked = selectHackathonModel({ stored: `hk:${B}`, models: [entry(A), entry(C)], defaultModelId: C, allowPersonalModels: false });
    expect(picked).toMatchObject({ kind: 'hackathon', model: { id: C }, fellBack: true });
  });

  test('"default" follows the organizer\'s default, else the first entry that is on', () => {
    expect(selectHackathonModel({ stored: 'hk:default', models, defaultModelId: C, allowPersonalModels: true })).toMatchObject({
      kind: 'hackathon',
      model: { id: C },
    });
    expect(selectHackathonModel({ stored: 'hk:default', models, defaultModelId: null, allowPersonalModels: true })).toMatchObject({
      model: { id: A },
    });
  });

  test('a default whose budget is used up is skipped for one that still has some', () => {
    const picked = selectHackathonModel({
      stored: 'hk:default',
      models: [entry(A, { exhausted: true }), entry(B)],
      defaultModelId: A,
      allowPersonalModels: false,
    });
    expect(picked).toMatchObject({ kind: 'hackathon', model: { id: B } });
  });

  test("one of the contestant's own models is kept only when the hackathon allows that", () => {
    expect(selectHackathonModel({ stored: 'gpt-6-luna', models, defaultModelId: A, allowPersonalModels: true })).toEqual({ kind: 'personal' });
    expect(selectHackathonModel({ stored: 'gpt-6-luna', models, defaultModelId: A, allowPersonalModels: false })).toMatchObject({
      kind: 'hackathon',
      model: { id: A },
    });
  });

  test('nothing switched on: their own model if allowed, otherwise nothing can run', () => {
    expect(selectHackathonModel({ stored: 'hk:default', models: [], defaultModelId: null, allowPersonalModels: true })).toEqual({ kind: 'personal' });
    expect(selectHackathonModel({ stored: 'hk:default', models: [], defaultModelId: null, allowPersonalModels: false })).toEqual({ kind: 'none' });
  });

  test('references parse strictly', () => {
    expect(parseHackathonModelRef('hk:default')).toEqual({ kind: 'default' });
    expect(parseHackathonModelRef(`hk:${A.toUpperCase()}`)).toEqual({ kind: 'entry', id: A });
    expect(parseHackathonModelRef('hk:not-a-uuid')).toBeNull();
    expect(parseHackathonModelRef('gpt-6-luna')).toBeNull();
    expect(parseHackathonModelRef(null)).toBeNull();
  });
});

describe('what a lineup entry may be made of', () => {
  const base: HackathonModelInput = {
    label: 'Free: GPT 6.2 Sol med',
    glyph: '🚀',
    description: null,
    enabled: true,
    harness: 'codex',
    source: 'chatgpt-plan',
    baseModelId: 'gpt-6.2-sol',
    apiModelId: 'gpt-6.2-sol',
    effort: 'medium',
    endpointBaseUrl: null,
    viaRelay: false,
    contextTokens: null,
    supportsImages: true,
    priceInput: null,
    priceCachedInput: null,
    priceOutput: null,
    budgetUsd: null,
    perUserBudgetUsd: null,
  };

  test('the example from the brief is valid', () => {
    expect(validateHackathonModelInput(base)).toEqual({});
  });

  test('a plan only runs through its own vendor\'s agent', () => {
    expect(harnessesFor('claude-plan', 'claude-sonnet-5-5')).toEqual(['claude-code']);
    expect(harnessesFor('chatgpt-plan', 'gpt-6.2-sol')).toEqual(['codex']);
    expect(validateHackathonModelInput({ ...base, harness: 'opencode' })).toHaveProperty('harness');
    expect(validateHackathonModelInput({ ...base, source: 'claude-plan', harness: 'codex' })).toHaveProperty('harness');
  });

  test('a Botflow key runs through OpenCode, plus the vendor\'s agent for Anthropic and OpenAI models', () => {
    expect(harnessesFor('platform', 'claude-sonnet-5-5')).toEqual(['opencode', 'claude-code']);
    expect(harnessesFor('platform', 'gpt-6.2-sol')).toEqual(['opencode', 'codex']);
    expect(harnessesFor('platform', 'gemini-4-neon')).toEqual(['opencode']);
    expect(validateHackathonModelInput({ ...base, source: 'platform', harness: 'claude-code' })).toHaveProperty('harness');
    expect(validateHackathonModelInput({ ...base, source: 'platform', baseModelId: null })).toHaveProperty('baseModelId');
  });

  test('a custom endpoint needs a plain http(s) base URL and may use any agent', () => {
    const endpoint = { ...base, source: 'endpoint' as const, baseModelId: null, apiModelId: 'qwen3', endpointBaseUrl: 'http://localhost:11434/v1' };
    for (const harness of ['opencode', 'codex', 'claude-code'] as const) {
      expect(validateHackathonModelInput({ ...endpoint, harness })).toEqual({});
    }
    expect(validateHackathonModelInput({ ...endpoint, endpointBaseUrl: 'ftp://x' })).toHaveProperty('endpointBaseUrl');
    expect(validateHackathonModelInput({ ...endpoint, endpointBaseUrl: 'https://user:pw@x.test/v1' })).toHaveProperty('endpointBaseUrl');
    expect(validateHackathonModelInput({ ...endpoint, endpointBaseUrl: null })).toHaveProperty('endpointBaseUrl');
  });

  test('glyphs: an emoji, a few characters, a known icon or a small image', () => {
    expect(validateHackathonModelInput({ ...base, glyph: 'AB' })).toEqual({});
    expect(validateHackathonModelInput({ ...base, glyph: 'icon:rocket' })).toEqual({});
    expect(validateHackathonModelInput({ ...base, glyph: 'icon:nope' })).toHaveProperty('glyph');
    expect(validateHackathonModelInput({ ...base, glyph: 'too long' })).toHaveProperty('glyph');
    expect(validateHackathonModelInput({ ...base, glyph: `data:image/png;base64,${'A'.repeat(100_000)}` })).toHaveProperty('glyph');
  });

  test('names, ids, prices and budgets are checked', () => {
    expect(validateHackathonModelInput({ ...base, label: '  ' })).toHaveProperty('label');
    expect(validateHackathonModelInput({ ...base, apiModelId: 'has space' })).toHaveProperty('apiModelId');
    expect(validateHackathonModelInput({ ...base, priceInput: -1 })).toHaveProperty('priceInput');
    expect(validateHackathonModelInput({ ...base, budgetUsd: Number.NaN })).toHaveProperty('budgetUsd');
    expect(validateHackathonModelInput({ ...base, contextTokens: 12 })).toHaveProperty('contextTokens');
  });
});

describe("the proxy's refusals reach the contestant as written", () => {
  test.each([
    [403, '{"type":"error","error":{"type":"invalid_request_error","message":"Hackathon: The organizer switched this model off. Pick another model and send your message again."}}'],
    [402, 'API Error: 402 {"error":{"message":"Hackathon: You\'ve used your model budget for this hackathon. Ask the organizer, or pick a model that isn\'t billed.","type":"insufficient_quota"}}'],
  ])('HTTP %i carrying a hackathon message is shown verbatim, not as a credentials or credits problem', (status, raw) => {
    const failure = failureFromText(raw, { provider: 'Anthropic', billing: 'hackathon' }, status);
    expect(failure.code).toBe('hackathon');
    expect(failure.message).toMatch(/^(The organizer switched this model off|You've used your model budget)/);
    expect(failure.message).not.toMatch(/Settings|credits|[{}"]/);
    expect(failure.retryable).toBe(true);
  });

  test('the mark survives being wrapped', () => {
    expect(hackathonErrorText('The hackathon is paused.')).toBe('Hackathon: The hackathon is paused.');
  });
});
