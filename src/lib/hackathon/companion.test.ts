/**
 * The companion that routes hackathon model requests through the admin's
 * computer (scripts/hackathon-companion.mjs): it forwards only with the
 * secret, only to places a model can be, and passes the answer through.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { http as mock, passthrough } from 'msw';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { server as network } from '@/test/network';
import { createCompanionServer, isLocalHost, refusalFor } from '../../../scripts/hackathon-companion.mjs';

const SECRET = 'bfrelay_test_secret';

let upstream: http.Server;
let companion: http.Server;
let upstreamUrl: string;
let companionUrl: string;
let received: { url: string; headers: http.IncomingHttpHeaders; body: string }[];
let events: { kind: string; status?: number; reason?: string }[];

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  });
}

beforeEach(async () => {
  received = [];
  events = [];
  upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    received.push({ url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() });
    res.writeHead(req.url?.includes('limit') ? 429 : 200, { 'content-type': 'application/json', 'set-cookie': 'a=b' });
    res.end(JSON.stringify({ ok: true }));
  });
  companion = createCompanionServer({ secret: SECRET, onEvent: (e) => void events.push(e) });
  [upstreamUrl, companionUrl] = await Promise.all([listen(upstream), listen(companion)]);
  // These are real local servers: let the requests through the network guard.
  network.use(mock.all('http://127.0.0.1:*/*', () => passthrough()));
});

afterEach(async () => {
  await Promise.all([upstream, companion].map((s) => new Promise((r) => s.close(r))));
});

const relay = (headers: Record<string, string>, body = '{"model":"m"}') =>
  fetch(`${companionUrl}/relay`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

describe('the companion', () => {
  test('forwards with the secret, without its own headers, and passes the answer back', async () => {
    const res = await relay({
      'x-botflow-relay-secret': SECRET,
      'x-botflow-relay-target': `${upstreamUrl}/v1/chat/completions?x=1`,
      authorization: 'Bearer sk-endpoint',
      'x-forwarded-for': '1.2.3.4',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.get('set-cookie')).toBeNull();

    expect(received).toHaveLength(1);
    expect(received[0].url).toBe('/v1/chat/completions?x=1');
    expect(received[0].body).toBe('{"model":"m"}');
    expect(received[0].headers.authorization).toBe('Bearer sk-endpoint');
    for (const name of Object.keys(received[0].headers)) {
      expect(name).not.toMatch(/^x-botflow-relay-|^x-forwarded-/);
    }
    expect(events).toEqual([expect.objectContaining({ kind: 'forwarded', status: 200 })]);
  });

  test("a model server's error is passed on as it is", async () => {
    const res = await relay({ 'x-botflow-relay-secret': SECRET, 'x-botflow-relay-target': `${upstreamUrl}/limit` });
    expect(res.status).toBe(429);
  });

  test.each([
    ['no secret', {}],
    ['a wrong secret', { 'x-botflow-relay-secret': 'guess' }],
    ['a secret of the right length but wrong', { 'x-botflow-relay-secret': SECRET.replace(/.$/, 'X') }],
  ])('%s → 401, nothing forwarded', async (_label, headers) => {
    const res = await relay({ ...headers, 'x-botflow-relay-target': `${upstreamUrl}/v1` });
    expect(res.status).toBe(401);
    expect(received).toEqual([]);
  });

  test('health tells a wrong secret from a wrong address', async () => {
    expect((await fetch(`${companionUrl}/health`)).status).toBe(401);
    const ok = await fetch(`${companionUrl}/health`, { headers: { 'x-botflow-relay-secret': SECRET } });
    expect(await ok.json()).toMatchObject({ ok: true, name: 'Botflow hackathon companion' });
    expect((await fetch(`${companionUrl}/elsewhere`)).status).toBe(404);
  });

  test('only forwards to model providers, this machine and private networks, unless told otherwise', () => {
    const none = new Set<string>();
    for (const ok of [
      'https://api.anthropic.com/v1/messages',
      'https://chatgpt.com/backend-api/codex/responses',
      'http://localhost:11434/v1/chat/completions',
      'http://192.168.1.20:8000/v1',
      'http://100.101.102.103:1234/v1',
      'https://studio.tail1234.ts.net/v1',
    ]) {
      expect(refusalFor(ok, none), ok).toBeNull();
    }
    for (const no of [
      'https://evil.example.com/v1',
      'http://api.openai.com/v1/responses', // a provider over plain http
      'https://user:pw@api.openai.com/v1',
      'file:///etc/passwd',
      'not a url',
      'http://172.32.0.1/v1', // just outside the private range
    ]) {
      expect(refusalFor(no, none), no).toBeTruthy();
    }
    expect(refusalFor('https://llm.example.com/v1', new Set(['llm.example.com']))).toBeNull();
    expect(isLocalHost('127.0.0.1')).toBe(true);
    expect(isLocalHost('8.8.8.8')).toBe(false);
  });

  test('a refused target is not contacted', async () => {
    const res = await relay({ 'x-botflow-relay-secret': SECRET, 'x-botflow-relay-target': 'https://evil.example.com/v1' });
    expect(res.status).toBe(403);
    expect(events).toEqual([expect.objectContaining({ kind: 'refused' })]);
  });
});
