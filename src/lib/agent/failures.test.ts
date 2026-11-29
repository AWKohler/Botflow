import { describe, expect, test } from 'vitest';
import {
  claudeLimitRejected,
  failureFromClaudeResult,
  failureFromOpenCodeError,
  failureFromText,
  legacyErrorType,
  retryFromClaudeApiRetry,
  retryFromOpenCodeStatus,
} from './failures';

describe('Claude Code results', () => {
  test('a successful result is not a failure', () => {
    expect(failureFromClaudeResult({ subtype: 'success', is_error: false, result: 'ok' }, null)).toBeNull();
  });

  test('a rejected plan window is a usage limit with its reset time', () => {
    const failure = failureFromClaudeResult(
      { subtype: 'success', is_error: true, api_error_status: 429, result: 'limit' },
      { status: 'rejected', rateLimitType: 'seven_day', resetsAt: 1_900_000_000 },
      { billing: 'claude-plan' },
    );
    expect(failure).toMatchObject({ class: 'usage_limit', code: 'seven_day', resetAt: new Date(1_900_000_000_000).toISOString() });
    expect(failure?.message).toContain('weekly usage limit');
  });

  test('a rejected window covered by paid overage is not a limit', () => {
    expect(claudeLimitRejected({ status: 'rejected', isUsingOverage: true, overageStatus: 'allowed' })).toBe(false);
    expect(claudeLimitRejected({ status: 'rejected', isUsingOverage: true, overageStatus: 'rejected' })).toBe(true);
  });

  test('a plain 429 with no plan limit is a short rate limit', () => {
    expect(failureFromClaudeResult({ subtype: 'success', is_error: true, api_error_status: 429, result: 'API Error: 429' }, null))
      .toMatchObject({ class: 'rate_limit', retryable: true });
  });

  test('running out of Botflow credits is its own class, in the proxy\'s words', () => {
    const failure = failureFromClaudeResult(
      { subtype: 'success', is_error: true, api_error_status: 402, result: 'API Error: 402 {"type":"error","error":{"message":"Botflow credits exhausted — this request doesn\'t fit your remaining weekly credit budget."}}' },
      null,
    );
    expect(failure?.class).toBe('credits');
    expect(failure?.message.startsWith('Botflow credits exhausted')).toBe(true);
    expect(failure?.retryable).toBe(false);
  });

  test('an over-long prompt points at the conversation, not the provider', () => {
    expect(failureFromClaudeResult({ subtype: 'success', is_error: true, terminal_reason: 'prompt_too_long', result: 'Prompt is too long' }, null))
      .toMatchObject({ class: 'context_overflow', retryable: false });
  });

  test('an aborted turn is a stop, not an error', () => {
    expect(failureFromClaudeResult({ subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_tools', errors: ['aborted'] }, null))
      .toMatchObject({ class: 'stopped' });
  });
});

describe('OpenCode errors', () => {
  test('are classified by name and status, not by text', () => {
    expect(failureFromOpenCodeError({ name: 'ProviderAuthError', message: 'nope' }, { provider: 'OpenAI', billing: 'api-key' })).toMatchObject({ class: 'auth' });
    expect(failureFromOpenCodeError({ name: 'ContextOverflowError', message: 'too big' })).toMatchObject({ class: 'context_overflow' });
    expect(failureFromOpenCodeError({ name: 'APIError', message: 'bad gateway', statusCode: 502 })).toMatchObject({ class: 'provider_unavailable', retryable: true });
    expect(failureFromOpenCodeError({ name: 'APIError', message: 'Botflow credits exhausted — weekly', statusCode: 402 })).toMatchObject({ class: 'credits' });
  });

  test('a ChatGPT plan limit carries the reset time from the response body', () => {
    const failure = failureFromOpenCodeError(
      { name: 'APIError', message: 'usage limit reached', statusCode: 429, responseBody: JSON.stringify({ error: { type: 'usage_limit_reached', resets_at: 1_900_000_000 } }) },
      { billing: 'chatgpt-plan' },
    );
    expect(failure).toMatchObject({ class: 'usage_limit', resetAt: new Date(1_900_000_000_000).toISOString() });
    expect(failure.message).toContain('ChatGPT plan');
  });
});

describe('unstructured text', () => {
  test('a stop is recognised and never shown as an error', () => {
    expect(failureFromText('Turn stopped (superseded by a new turn or stopped by the user).')).toMatchObject({ class: 'stopped' });
  });

  test('a gateway outage page becomes a plain sentence, with the page kept as details', () => {
    const failure = failureFromText('upstream connect error or disconnect/reset before headers. reset reason: overflow', { provider: 'Anthropic' });
    expect(failure.class).toBe('provider_unavailable');
    expect(failure.message).toBe('Anthropic is temporarily unavailable. This is on their side, not your project. Try again in a moment.');
    expect(failure.details).toContain('upstream connect error');
  });

  test('text nothing recognises is shown as it is', () => {
    expect(failureFromText('Session never started working within 60s of prompt acceptance')).toMatchObject({
      class: 'agent_error',
      message: 'Session never started working within 60s of prompt acceptance',
    });
  });
});

describe('retries', () => {
  test('Claude Code reports its attempt, limit and delay', () => {
    expect(retryFromClaudeApiRetry({ attempt: 3, max_retries: 10, retry_delay_ms: 8000, error_status: 429, error: 'rate_limit' }))
      .toEqual({ attempt: 3, maxAttempts: 10, delayMs: 8000, reason: 'rate limited' });
    expect(retryFromClaudeApiRetry({ attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: null, error: 'unknown' }).reason).toBe('connection lost');
  });

  test('OpenCode reports when its next attempt is', () => {
    expect(retryFromOpenCodeStatus({ attempt: 2, message: 'Too Many Requests', next: 10_000 }, 4_000))
      .toEqual({ attempt: 2, maxAttempts: null, delayMs: 6000, reason: 'rate limited' });
  });
});

test('every class maps onto the older banner vocabulary', () => {
  expect(legacyErrorType(failureFromText('x', undefined, 429))).toBe('rate_limit');
  expect(legacyErrorType(failureFromText('x', undefined, 401))).toBe('auth');
  expect(legacyErrorType(failureFromText('x', undefined, 402))).toBe('quota_exceeded');
});
