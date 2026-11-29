/**
 * The steering handshake, with both real halves: the server's shell script
 * (sendSteer) and the bridge's inbox (STEER_LIB_SOURCE) running as a real
 * process against a temp directory.
 */
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalSandbox, type LocalSandbox } from '@/test/local-sandbox';
import { threadSteerDir } from './claude-code/bridge-control';
import { sendSteer } from './steer';
import { STEER_LIB_SOURCE } from './steer-script';

const THREAD = '11111111-1111-4111-8111-111111111111';

let local: LocalSandbox;
let bridge: ChildProcess | null = null;
let lines: Array<Record<string, unknown>> = [];

beforeEach(() => {
  local = createLocalSandbox();
  lines = [];
});
afterEach(() => {
  bridge?.kill('SIGKILL');
  bridge = null;
  local.cleanup();
});

const steerDir = () => local.local(threadSteerDir(THREAD));
const sandbox = () => local.sandbox as unknown as Parameters<typeof sendSteer>[0];

/** A stand-in bridge: accepts steers, and on "close" reports the leftovers. */
async function startBridge(): Promise<void> {
  const script = path.join(local.root, 'bridge.mjs');
  fs.writeFileSync(
    script,
    `${STEER_LIB_SOURCE}
const say = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
steerOpen((m) => say({ got: m }));
say({ open: true });
process.stdin.on("data", (d) => {
  if (String(d).includes("close")) { say({ closed: steerClose() }); }
  if (String(d).includes("exit")) process.exit(0);
});
setInterval(() => {}, 1000);
`,
  );
  bridge = spawn(process.execPath, [script], { env: { ...process.env, BOTFLOW_STEER_DIR: steerDir() }, stdio: ['pipe', 'pipe', 'inherit'] });
  let buffer = '';
  bridge.stdout!.on('data', (d) => {
    buffer += String(d);
    const parts = buffer.split('\n');
    buffer = parts.pop() ?? '';
    for (const line of parts) if (line.trim()) lines.push(JSON.parse(line));
  });
  await until(() => lines.some((l) => l.open));
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

const message = (n: number) => ({ id: `0000000${n}-0000-4000-8000-000000000000`, text: `steer ${n}`, userId: 'user_a' });

describe('sending a message into a running turn', () => {
  test('with no bridge accepting, the message is refused and nothing is left behind', async () => {
    expect(await sendSteer(sandbox(), THREAD, message(1))).toBe('closed');
    expect(fs.readdirSync(steerDir())).toEqual([]);
  });

  test('a running bridge receives messages in the order they were sent', async () => {
    await startBridge();
    expect(await sendSteer(sandbox(), THREAD, message(1))).toBe('sent');
    expect(await sendSteer(sandbox(), THREAD, message(2))).toBe('sent');
    await until(() => lines.filter((l) => l.got).length === 2);
    expect(lines.filter((l) => l.got).map((l) => (l.got as { text: string }).text)).toEqual(['steer 1', 'steer 2']);
    // Taken files are removed; only the marker remains.
    expect(fs.readdirSync(steerDir())).toEqual(['open']);
  });

  test('a message with shell metacharacters arrives unchanged', async () => {
    await startBridge();
    const text = 'rename `a` to "$HOME"; rm -rf / && echo \'done\'\nsecond line';
    expect(await sendSteer(sandbox(), THREAD, { ...message(3), text })).toBe('sent');
    await until(() => lines.some((l) => l.got));
    expect((lines.find((l) => l.got)!.got as { text: string }).text).toBe(text);
  });

  test('once the bridge stops accepting, a message is refused instead of lost', async () => {
    await startBridge();
    bridge!.stdin!.write('close\n');
    await until(() => lines.some((l) => l.closed));
    expect(await sendSteer(sandbox(), THREAD, message(4))).toBe('closed');
    expect(fs.readdirSync(steerDir())).toEqual([]);
  });

  test('a message that lands just before the bridge closes is handed back, not dropped', async () => {
    await startBridge();
    // Published, but the bridge closes before its next poll reads it.
    const dir = steerDir();
    fs.writeFileSync(path.join(dir, '000000000000001-late.json'), JSON.stringify(message(5)));
    bridge!.stdin!.write('close\n');
    await until(() => lines.some((l) => l.closed || l.got));
    const delivered = lines.filter((l) => l.got).map((l) => (l.got as { id: string }).id);
    const leftover = ((lines.find((l) => l.closed)?.closed ?? []) as Array<{ id: string }>).map((m) => m.id);
    // Exactly one of the two paths has it.
    expect([...delivered, ...leftover]).toEqual([message(5).id]);
  });

  test('a new turn does not inherit an old turn\'s unread messages', async () => {
    const dir = steerDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '000000000000001-stale.json'), JSON.stringify(message(6)));
    await startBridge();
    await new Promise((r) => setTimeout(r, 600));
    expect(lines.filter((l) => l.got)).toEqual([]);
  });
});
