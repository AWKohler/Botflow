#!/usr/bin/env node
/**
 * Botflow hackathon companion: routes a hackathon's model requests through
 * this computer.
 *
 * Run it on the admin's computer during a hackathon. Botflow's servers then
 * send the requests for the lineup entries marked "Route through my computer"
 * here, and this forwards them: to a model server on this machine or network
 * (Ollama, LM Studio, vLLM…), or out to a provider from this connection
 * instead of Botflow's servers.
 *
 *   node scripts/hackathon-companion.mjs --secret <secret from the Models tab>
 *
 * Botflow must be able to reach it over https. With Tailscale:
 *
 *   tailscale funnel --bg 8787
 *
 * then paste the https address it prints into Hackathon admin → Models →
 * "Route models through your computer", and press Test.
 *
 * Options:
 *   --secret <s>   shared secret (or BOTFLOW_RELAY_SECRET). Required.
 *   --port <n>     port to listen on (default 8787, or BOTFLOW_RELAY_PORT)
 *   --host <addr>  address to listen on (default 127.0.0.1: Funnel connects locally)
 *   --allow <host> also forward to this host (repeatable; "host" or "host:port")
 *   --quiet        don't print a line per request
 *
 * What it will forward to: the model providers Botflow uses, anything on this
 * machine or a private network, and hosts named with --allow. Every request
 * must carry the secret; anything else gets a 401 and is not forwarded.
 *
 * No dependencies: Node 18 or newer.
 */
import http from 'node:http';
import os from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

export const COMPANION_VERSION = '1.0.0';

const TARGET_HEADER = 'x-botflow-relay-target';
const SECRET_HEADER = 'x-botflow-relay-secret';

/** Providers a hackathon model may be served from. */
const PROVIDER_HOSTS = new Set([
  'api.anthropic.com',
  'api.openai.com',
  'chatgpt.com',
  'generativelanguage.googleapis.com',
  'api.x.ai',
  'api.fireworks.ai',
  'api.together.xyz',
  'openrouter.ai',
]);

/** Never forwarded in either direction: they describe one hop, not the message. */
const HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/**
 * Loopback, private ranges, link-local, Tailscale's range and names that only resolve locally.
 * @param {string} hostname
 */
export function isLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.ts.net')) return true;
  if (host === '::1' || host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Why a target may not be forwarded to, or null when it may.
 * @param {string} target
 * @param {Set<string>} allow
 * @returns {string | null}
 */
export function refusalFor(target, allow) {
  let url;
  try {
    url = new URL(target);
  } catch {
    return 'The target is not a URL.';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'Only http and https targets are forwarded.';
  if (url.username || url.password) return 'A target may not carry a sign-in.';
  const host = url.hostname.toLowerCase();
  const hostPort = `${host}:${url.port || (url.protocol === 'https:' ? '443' : '80')}`;
  if (allow.has(host) || allow.has(hostPort)) return null;
  if (isLocalHost(host)) return null;
  // A provider is only ever reached over https.
  if (PROVIDER_HOSTS.has(host)) return url.protocol === 'https:' ? null : 'Providers are reached over https only.';
  return `This companion does not forward to ${host}. Start it with --allow ${host} to let it.`;
}

function secretsMatch(given, expected) {
  if (typeof given !== 'string' || given.length === 0) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * What happened to one request, for the log.
 * @typedef {{ kind: 'forwarded' | 'refused' | 'failed', target?: string, status?: number, ms?: number, bytes?: number, reason?: string }} CompanionEvent
 */

/**
 * The relay as an http.Server (not listening yet).
 *   secret  required; every request must send it
 *   allow   extra hosts ("host" or "host:port") to forward to
 *   onEvent called once per request with what happened, for the log
 * @param {{ secret: string, allow?: string[], onEvent?: (event: CompanionEvent) => void }} options
 */
export function createCompanionServer({ secret, allow = [], onEvent = () => {} }) {
  if (!secret) throw new Error('A secret is required.');
  const allowed = new Set(allow.map((h) => String(h).toLowerCase()));

  return http.createServer(async (req, res) => {
    const started = Date.now();
    const path = (req.url || '/').split('?')[0];
    const authorized = secretsMatch(req.headers[SECRET_HEADER], secret);

    if (path === '/health') {
      // Says it is a companion to anyone (so a wrong address is easy to tell
      // from a wrong secret), and nothing more without the secret.
      if (!authorized) return sendJson(res, 401, { ok: false, name: 'Botflow hackathon companion', error: 'Wrong or missing secret.' });
      return sendJson(res, 200, { ok: true, name: 'Botflow hackathon companion', version: COMPANION_VERSION, host: os.hostname() });
    }
    if (path !== '/relay') return sendJson(res, 404, { error: 'Not found' });
    if (!authorized) {
      onEvent({ kind: 'refused', reason: 'wrong secret', status: 401 });
      return sendJson(res, 401, { error: { message: 'Wrong or missing relay secret.', type: 'relay_unauthorized' } });
    }

    const target = req.headers[TARGET_HEADER];
    const refusal = typeof target === 'string' ? refusalFor(target, allowed) : 'No target was given.';
    if (refusal) {
      onEvent({ kind: 'refused', reason: refusal, status: 403, target: typeof target === 'string' ? target : undefined });
      return sendJson(res, 403, { error: { message: refusal, type: 'relay_refused' } });
    }

    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      const key = name.toLowerCase();
      if (HOP_HEADERS.has(key) || key.startsWith('x-botflow-relay-') || key.startsWith('x-forwarded-') || key.startsWith('tailscale-')) continue;
      if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
    }
    // The answer is passed on as it is read: ask for it uncompressed.
    headers.set('accept-encoding', 'identity');

    const abort = new AbortController();
    // Botflow hung up (the contestant stopped the turn): stop asking the model.
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });

    let upstream;
    try {
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const body = hasBody ? await readBody(req) : undefined;
      upstream = await fetch(target, { method: req.method, headers, body, redirect: 'manual', signal: abort.signal });
    } catch (err) {
      if (abort.signal.aborted) return;
      const message = err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err);
      onEvent({ kind: 'failed', target, ms: Date.now() - started, reason: message });
      return sendJson(res, 502, { error: { message: `The relay could not reach the model's server: ${message}`, type: 'relay_unreachable' } });
    }

    const responseHeaders = {};
    upstream.headers.forEach((value, name) => {
      const key = name.toLowerCase();
      if (HOP_HEADERS.has(key) || key === 'content-encoding' || key === 'set-cookie') return;
      responseHeaders[key] = value;
    });
    res.writeHead(upstream.status, responseHeaders);

    let bytes = 0;
    if (upstream.body) {
      const stream = Readable.fromWeb(upstream.body);
      stream.on('data', (chunk) => {
        bytes += chunk.length;
      });
      stream.on('error', () => res.destroy());
      stream.on('end', () => onEvent({ kind: 'forwarded', target, status: upstream.status, ms: Date.now() - started, bytes }));
      stream.pipe(res);
    } else {
      res.end();
      onEvent({ kind: 'forwarded', target, status: upstream.status, ms: Date.now() - started, bytes });
    }
  });
}

/* ---------------------------------- CLI ----------------------------------- */

function parseArgs(argv) {
  const out = { allow: [], quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--secret') out.secret = next();
    else if (arg.startsWith('--secret=')) out.secret = arg.slice(9);
    else if (arg === '--port') out.port = Number(next());
    else if (arg.startsWith('--port=')) out.port = Number(arg.slice(7));
    else if (arg === '--host') out.host = next();
    else if (arg.startsWith('--host=')) out.host = arg.slice(7);
    else if (arg === '--allow') out.allow.push(next());
    else if (arg.startsWith('--allow=')) out.allow.push(arg.slice(8));
    else if (arg === '--quiet' || arg === '-q') out.quiet = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else {
      console.error(`Unknown option: ${arg}`);
      out.help = true;
    }
  }
  return out;
}

/** This machine's Tailscale name ("mac.tail1234.ts.net"), when Tailscale is installed and up. */
function tailscaleName() {
  return new Promise((resolve) => {
    execFile('tailscale', ['status', '--json'], { timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      try {
        const name = JSON.parse(stdout)?.Self?.DNSName;
        resolve(typeof name === 'string' && name ? name.replace(/\.$/, '') : null);
      } catch {
        resolve(null);
      }
    });
  });
}

const dim = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const red = (s) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s);
const green = (s) => (process.stdout.isTTY ? `\x1b[32m${s}\x1b[0m` : s);

function clock() {
  return new Date().toLocaleTimeString('en-GB', { hour12: false });
}

function describeTarget(target) {
  try {
    const url = new URL(target);
    return `${url.host}${url.pathname}`;
  } catch {
    return String(target);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const secret = args.secret || process.env.BOTFLOW_RELAY_SECRET;
  const port = args.port || Number(process.env.BOTFLOW_RELAY_PORT) || 8787;
  const host = args.host || '127.0.0.1';
  if (args.help || !secret) {
    console.log(
      [
        'Botflow hackathon companion',
        '',
        '  node scripts/hackathon-companion.mjs --secret <secret> [--port 8787] [--allow host] [--quiet]',
        '',
        'The secret is shown once in Hackathon admin → Models → "Route models through your computer".',
        'Then make it reachable:  tailscale funnel --bg 8787',
      ].join('\n'),
    );
    process.exit(secret ? 0 : 1);
  }

  const totals = { forwarded: 0, refused: 0, failed: 0, bytes: 0 };
  const server = createCompanionServer({
    secret,
    allow: args.allow,
    onEvent(event) {
      if (event.kind === 'forwarded') {
        totals.forwarded++;
        totals.bytes += event.bytes;
        if (!args.quiet) {
          const status = event.status >= 400 ? red(String(event.status)) : green(String(event.status));
          console.log(`${dim(clock())}  ${status}  ${describeTarget(event.target)}  ${dim(`${event.ms} ms · ${(event.bytes / 1024).toFixed(1)} kB`)}`);
        }
      } else if (event.kind === 'refused') {
        totals.refused++;
        console.log(`${dim(clock())}  ${red('refused')}  ${event.target ? describeTarget(event.target) : ''}  ${dim(event.reason)}`);
      } else {
        totals.failed++;
        console.log(`${dim(clock())}  ${red('failed')}   ${describeTarget(event.target)}  ${dim(event.reason)}`);
      }
    },
  });

  server.on('error', (err) => {
    console.error(red(err.code === 'EADDRINUSE' ? `Port ${port} is already in use. Pick another with --port.` : String(err)));
    process.exit(1);
  });
  server.listen(port, host, async () => {
    const name = await tailscaleName();
    console.log(bold('Botflow hackathon companion') + dim(`  v${COMPANION_VERSION}`));
    console.log(`Listening on http://${host}:${port}`);
    console.log('');
    console.log('Make it reachable from Botflow:');
    console.log(`  ${bold(`tailscale funnel --bg ${port}`)}`);
    console.log(
      name
        ? `Then paste ${bold(`https://${name}`)} into Hackathon admin → Models → "Route models through your computer" and press Test.`
        : 'Then paste the https address it prints into Hackathon admin → Models → "Route models through your computer" and press Test.',
    );
    if (args.allow.length) console.log(dim(`Also forwarding to: ${args.allow.join(', ')}`));
    console.log(dim('Forwarding to model providers, this machine and private networks. Ctrl+C to stop.'));
    console.log('');
  });

  const stop = () => {
    console.log('');
    console.log(dim(`Stopped. Forwarded ${totals.forwarded} request${totals.forwarded === 1 ? '' : 's'} (${(totals.bytes / 1024 / 1024).toFixed(1)} MB), refused ${totals.refused}, failed ${totals.failed}.`));
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
