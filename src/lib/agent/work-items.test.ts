import { describe, expect, test } from 'vitest';
import {
  canonicalToolName,
  describeGroup,
  diffStats,
  diffTexts,
  displayPath,
  finishWorkItem,
  groupWorkItems,
  startWorkItem,
  workItemFromToolPart,
  type WorkItem,
} from './work-items';

describe('one name per tool across agents', () => {
  test.each([
    ['Read', 'read'],
    ['read', 'read'],
    ['Agent', 'task'],
    ['Task', 'task'],
    ['AskUserQuestion', 'ask_question'],
    ['askQuestion', 'ask_question'],
    ['mcp__botflow__ask_question', 'ask_question'],
    ['botflow_convex_deploy', 'convex_deploy'],
    ['mcp__botflow__convex_deploy', 'convex_deploy'],
    ['mcp__github__create_issue', 'mcp__github__create_issue'],
  ])('%s → %s', (raw, expected) => {
    expect(canonicalToolName(raw)).toBe(expected);
  });

  test('the same edit from either agent is the same work item', () => {
    const claude = startWorkItem({ id: 'a', name: 'Edit', input: { file_path: '/vercel/sandbox/src/a.ts', old_string: 'x = 1', new_string: 'x = 2' } });
    const opencode = startWorkItem({ id: 'a', name: 'edit', input: { filePath: '/vercel/sandbox/src/a.ts', oldString: 'x = 1', newString: 'x = 2' } });
    expect(opencode).toEqual(claude);
    expect(claude).toMatchObject({ kind: 'file_change', title: 'Edit', detail: 'src/a.ts', files: [{ additions: 1, deletions: 1 }] });
  });

  test("Botflow's own tools are named in plain words", () => {
    expect(startWorkItem({ id: 'a', name: 'mcp__botflow__convex_deploy', input: {} })).toMatchObject({ kind: 'host_tool', title: 'Convex deploy' });
    expect(startWorkItem({ id: 'a', name: 'botflow_request_env_var', input: { key: 'STRIPE_KEY' } })).toMatchObject({ kind: 'host_tool', title: 'Request env var', detail: 'STRIPE_KEY' });
  });
});

describe('paths', () => {
  test('are shown relative to the project', () => {
    expect(displayPath('/vercel/sandbox/src/app.tsx')).toBe('src/app.tsx');
    expect(displayPath('/work/dir/src/app.tsx', '/work/dir')).toBe('src/app.tsx');
    expect(displayPath('/etc/hosts')).toBe('/etc/hosts');
  });
});

describe('diffs', () => {
  test('a changed line in the middle is one removal and one addition, with context', () => {
    const d = diffTexts('a\nb\nc\nd\ne\n', 'a\nb\nX\nd\ne\n');
    expect(d).toMatchObject({ additions: 1, deletions: 1, truncated: false });
    expect(d.diff.split('\n')).toEqual(['@@ -1,5 +1,5 @@', ' a', ' b', '-c', '+X', ' d', ' e']);
  });

  test('identical texts have no diff', () => {
    expect(diffTexts('same\n', 'same\n')).toEqual({ diff: '', additions: 0, deletions: 0, truncated: false });
  });

  test('a very long diff is shortened but its counts stay exact', () => {
    const before = Array.from({ length: 1000 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 1000 }, (_, i) => `new ${i}`).join('\n');
    const d = diffTexts(before, after);
    expect(d).toMatchObject({ additions: 1000, deletions: 1000, truncated: true });
    expect(d.diff.split('\n').length).toBeLessThanOrEqual(400);
  });

  test('headers are not counted as changes', () => {
    expect(diffStats('--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n+more')).toEqual({ additions: 2, deletions: 1 });
  });
});

describe('results', () => {
  test("a command's non-zero exit is a failure even when the tool call succeeded", () => {
    const started = startWorkItem({ id: 'c', name: 'bash', input: { command: 'pnpm build' } });
    const done = finishWorkItem(started, { output: 'Failed to compile.', native: { output: 'Failed to compile.', exit: 1 } });
    expect(done).toMatchObject({ status: 'failed', command: { exitCode: 1, output: 'Failed to compile.' } });
  });

  test('long command output keeps its end, where the error is', () => {
    const output = `${'noise\n'.repeat(5000)}THE ERROR`;
    const done = finishWorkItem(startWorkItem({ id: 'c', name: 'Bash', input: { command: 'x' } }), { output });
    expect(done.command?.truncated).toBe(true);
    expect(done.command?.output?.endsWith('THE ERROR')).toBe(true);
  });

  test('a patch names every file it touches', () => {
    const item = startWorkItem({
      id: 'p',
      name: 'apply_patch',
      input: { patchText: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+hello\n*** End Patch' },
    });
    expect(item.files).toMatchObject([
      { path: 'src/a.ts', operation: 'edit', additions: 1, deletions: 1 },
      { path: 'src/b.ts', operation: 'create', additions: 1, deletions: 0 },
    ]);
    expect(item.detail).toBe('2 files');
  });
});

describe('turns saved before work items existed', () => {
  test('a saved tool part is described from its name and input', () => {
    const item = workItemFromToolPart('mcp__botflow__ask_question', { toolCallId: 'q', state: 'input-available', input: { questions: [{ question: 'Which colour?' }] } });
    expect(item).toMatchObject({ kind: 'question', status: 'running', detail: 'Which colour?' });
  });

  test('a call with no result in a finished turn was interrupted', () => {
    const part = { toolCallId: 't', state: 'input-available', input: { command: 'sleep 99' } };
    expect(workItemFromToolPart('bash', part).status).toBe('running');
    expect(workItemFromToolPart('bash', part, { turnOver: true }).status).toBe('interrupted');
  });
});

describe('grouping', () => {
  const item = (id: string, kind: WorkItem['kind'], status: WorkItem['status'] = 'done'): WorkItem => ({ id, kind, tool: kind, status, title: kind });

  test('three or more finished lookups in a row share a row; two do not', () => {
    const grouped = groupWorkItems([item('1', 'read'), item('2', 'search'), item('3', 'read'), item('4', 'command'), item('5', 'read'), item('6', 'read')]);
    expect(grouped.map((g) => g.kind)).toEqual(['group', 'command', 'read', 'read']);
    expect(describeGroup(grouped[0] as Extract<(typeof grouped)[number], { kind: 'group' }>)).toBe('Read 2 files, searched 1 time');
  });

  test('a lookup still running or failed is never folded away', () => {
    const grouped = groupWorkItems([item('1', 'read'), item('2', 'read'), item('3', 'read', 'running')]);
    expect(grouped.map((g) => g.kind)).toEqual(['read', 'read', 'read']);
    expect(groupWorkItems([item('1', 'read'), item('2', 'read', 'failed'), item('3', 'read'), item('4', 'read')]).map((g) => g.kind)).toEqual(['read', 'read', 'read', 'read']);
  });
});
