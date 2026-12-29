import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyTextEdit, findClosestLines } from '../../src/capabilities/workspace/edit.js';
import { buildWorkspaceOverview, createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';
import type { CapabilityContext, Minion } from '../../src/core/types/index.js';

function makeContext(workspace: string, minion: Minion, all: Map<string, Minion>): CapabilityContext {
  return {
    minionId: minion.id,
    workspace,
    signal: new AbortController().signal,
    emit: () => {},
    runtime: {
      get: (id: string) => all.get(id)!,
      list: () => [...all.values()],
      spawn: async () => { throw new Error('unused'); },
      spawnTeam: async () => { throw new Error('unused'); },
      configure: async () => { throw new Error('unused'); },
      retire: async () => ({ undelivered: [], inProgress: [] }),
      send: () => {},
      wait: () => ({ waiting: false, pending: [] }),
      complete: () => {},
      resetHistory: () => {},
      activateCapabilities: () => ({ activated: [] }),
    },
  };
}

test('findClosestLines ignores punctuation-only lines like "}" and applyTextEdit includes ±4-line snippet on mismatch', () => {
  const lines = [
    'export function alpha() {',
    '  const x = 1;',
    '  return x;',
    '}',
    '',
    'export function computeTotalPrice(items: number[], taxRate: number) {',
    '  const subtotal = items.reduce((sum, v) => sum + v, 0);',
    '  const tax = subtotal * taxRate;',
    '  return subtotal + tax;',
    '}',
    '',
    'export function omega() {',
    '  return true;',
    '}',
  ];
  const content = lines.join('\n');
  const needle = 'export function computeTotalPrice(items: number[], tax: number) {\n  return 0;\n}';

  const closest = findClosestLines(content, needle);
  assert.ok(closest.length > 0);
  assert.equal(closest[0]!.line, 6);
  assert.ok(closest.every(c => c.text !== '}'), `must not suggest isolated "}": ${JSON.stringify(closest)}`);

  assert.throws(
    () => applyTextEdit(content, needle, 'replacement', false, 'edits[0]: '),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /edits\[0\]: oldText not found\. Closest lines: 6:/);
      assert.match(err.message, /Context around line 6:/);
      assert.match(err.message, /2\|   const x = 1;/);
      assert.match(err.message, /6\| export function computeTotalPrice/);
      assert.match(err.message, /10\| \}/);
      return true;
    },
  );
});

test('findClosestLines falls back to first/last anchors when the longest line changed and includes ±4-line context', () => {
  const content = [
    'export function prepareOrder() {',
    '  const currency = "USD";',
    '  const normalized = normalizePayload(rawInput);',
    '  const finalizedTotal = computeFinalAmount(normalized);',
    '  return finalizedTotal;',
    '}',
  ].join('\n');
  // Longest line in oldText is completely unrelated/outdated, while first and last lines still match.
  const needle = [
    'export function prepareOrder() {',
    '  const deprecatedCompletelyDifferentLongestIdentifierExpressionThatNoLongerExistsAnywhere = 42;',
    '  return finalizedTotal;',
    '}',
  ].join('\n');

  const closest = findClosestLines(content, needle);
  assert.ok(closest.length > 0, 'must still match via first/last anchor lines');
  assert.ok(closest.some(c => c.line === 1 || c.line === 5), `expected line 1 or 5, got ${JSON.stringify(closest)}`);

  assert.throws(
    () => applyTextEdit(content, needle, 'replacement', false, ''),
    err => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /oldText not found\. Closest lines:/);
      assert.match(err.message, /Context around line (1|5):/);
      assert.match(err.message, /1\| export function prepareOrder\(\) \{/);
      assert.match(err.message, /5\|   return finalizedTotal;/);
      return true;
    },
  );
});
test('applyTextEdit supports strictly unique indentation-tolerant multi-line fallback and shifts newText indentation', () => {
  const content = [
    'class Demo {',
    '  run() {',
    '    if (ready) {',
    '      const a = 1;',
    '      return a + 2;',
    '    }',
    '  }',
    '}',
  ].join('\n');

  // Under-indented oldText/newText (2 spaces instead of 6 spaces), strictly unique 2-line block.
  const res = applyTextEdit(
    content,
    '  const a = 1;\n  return a + 2;',
    '  const a = 10;\n  return a * 2;',
    false,
    '',
  );
  assert.equal(res.indentAdjusted, true);
  assert.equal(res.replacements, 1);
  assert.ok(res.next.includes('      const a = 10;\n      return a * 2;'));

  // Ambiguous indentation-normalized block must NOT be auto-applied.
  const duplicated = [
    '  const a = 1;',
    '  return a + 2;',
    '    const a = 1;',
    '    return a + 2;',
  ].join('\n');
  assert.throws(
    () => applyTextEdit(duplicated, 'const a = 1;\nreturn a + 2;', 'const a = 9;\nreturn a;', false, ''),
    /oldText not found/,
  );
});

test('shell attribution does not steal files edited by another minion or outside writablePaths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-shell-attr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  await writeFile(join(dir, 'frontend.ts'), 'export const ui = 1;\n', 'utf8');
  await writeFile(join(dir, 'backend.ts'), 'export const api = 1;\n', 'utf8');
  await writeFile(join(dir, 'other.ts'), 'export const other = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

  const mFe: Minion = { id: 'm-fe', name: 'fe', instructions: '', model: 'm', capabilities: [], status: 'running', history: [], writablePaths: ['frontend.ts'] };
  const mBe: Minion = { id: 'm-be', name: 'be', instructions: '', model: 'm', capabilities: [], status: 'running', history: [], writablePaths: ['backend.ts'] };
  const all = new Map<string, Minion>([[mFe.id, mFe], [mBe.id, mBe]]);

  const tracker = new WorkspaceTracker();
  const caps = createWorkspaceCapabilities({ tracker });
  const readTool = caps.find(c => c.name === 'read')!;
  const editTool = caps.find(c => c.name === 'edit')!;
  const shellTool = caps.find(c => c.name === 'shell')!;

  const feCtx = makeContext(dir, mFe, all);
  const beCtx = makeContext(dir, mBe, all);

  await readTool.execute({ path: 'frontend.ts' }, feCtx);
  await readTool.execute({ path: 'backend.ts' }, beCtx);

  // Start backend shell while frontend concurrently edits frontend.ts and an external write touches other.ts.
  const shellPromise = shellTool.execute({
    command: `node -e "setTimeout(() => { require('fs').writeFileSync('backend.ts', 'export const api = 2;\\n'); }, 150)"`,
  }, beCtx);

  await new Promise(r => setTimeout(r, 40));
  await editTool.execute({ path: 'frontend.ts', oldText: 'ui = 1', newText: 'ui = 2' }, feCtx);
  await writeFile(join(dir, 'other.ts'), 'export const other = 99;\n', 'utf8');
  await shellPromise;

  // backend must only be attributed backend.ts — NOT frontend.ts (knownDigest match + outside scope) or other.ts (outside scope).
  assert.deepEqual(tracker.touchedFiles('m-be'), ['backend.ts']);
  assert.deepEqual(tracker.touchedFiles('m-fe'), ['frontend.ts']);

  // frontend can edit frontend.ts again with zero false CAS conflict from backend's shell.
  await editTool.execute({ path: 'frontend.ts', oldText: 'ui = 2', newText: 'ui = 3' }, feCtx);
  assert.equal(await readFile(join(dir, 'frontend.ts'), 'utf8'), 'export const ui = 3;\n');
});

test('Git shell attribution distinguishes new deletions, unchanged deletions and recovery to clean', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-shell-delete-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  await writeFile(join(dir, 'shared.txt'), 'base');
  execFileSync('git', ['add', 'shared.txt'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: dir });

  const tracker = new WorkspaceTracker();
  const shell = createWorkspaceCapabilities({ tracker }).find(c => c.name === 'shell')!;
  const owner: Minion = { id: 'owner', name: 'owner', instructions: '', model: 'm', capabilities: [], status: 'running', history: [] };
  const peer = { ...owner, id: 'peer', name: 'peer' };
  const members = new Map([[owner.id, owner], [peer.id, peer]]);
  const file = join(dir, 'shared.txt');
  await shell.execute({ command: `node -e "require('fs').unlinkSync('shared.txt')"` }, makeContext(dir, owner, members));
  assert.deepEqual(tracker.touchedFiles(owner.id), ['shared.txt']);
  await shell.execute({ command: 'echo done' }, makeContext(dir, peer, members));
  assert.deepEqual(tracker.touchedFiles(peer.id), []);
  tracker.assertFreshForWrite(file, 'shared.txt', owner.id, undefined, null);

  await shell.execute({ command: `node -e "require('fs').writeFileSync('shared.txt', 'base')"` }, makeContext(dir, peer, members));
  assert.deepEqual(tracker.touchedFiles(peer.id), ['shared.txt']);
  assert.throws(() => tracker.assertFreshForWrite(file, 'shared.txt', owner.id), /modified by peer/);
});

test('read auto-swaps reversed positive startLine/endLine ranges and marks rangeSwapped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-read-swap-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'sample.txt'), ['line-1', 'line-2', 'line-3', 'line-4', 'line-5'].join('\n') + '\n', 'utf8');

  const tracker = new WorkspaceTracker();
  const caps = createWorkspaceCapabilities({ tracker });
  const readTool = caps.find(c => c.name === 'read')!;
  const member: Minion = { id: 'm-1', name: 'reader', instructions: '', model: 'm', capabilities: [], status: 'running', history: [] };
  const ctx = makeContext(dir, member, [member]);

  const swapped = await readTool.execute({ path: 'sample.txt', startLine: 4, endLine: 2 }, ctx) as {
    startLine: number;
    endLine: number;
    content: string;
    rangeSwapped?: boolean;
  };
  assert.equal(swapped.startLine, 2);
  assert.equal(swapped.endLine, 4);
  assert.equal(swapped.rangeSwapped, true);
  assert.match(swapped.content, /2\| line-2/);
  assert.match(swapped.content, /4\| line-4/);
});

test('workspace probes Git again after init and attributes only non-ignored shell outputs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-git-init-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.doesNotMatch(await buildWorkspaceOverview(dir) ?? '', /Git branch:/);
  execFileSync('git', ['init', '-q', '-b', 'fresh'], { cwd: dir });
  await writeFile(join(dir, '.gitignore'), 'ignored.txt');
  assert.match(await buildWorkspaceOverview(dir) ?? '', /Git branch: fresh/);

  const tracker = new WorkspaceTracker();
  const shell = createWorkspaceCapabilities({ tracker }).find(c => c.name === 'shell')!;
  const owner: Minion = { id: 'owner', name: 'owner', instructions: '', model: 'm', capabilities: [], status: 'running', history: [] };
  await shell.execute({ command: `node -e "for (const f of ['ignored.txt','output.txt']) require('fs').writeFileSync(f,'x')"` },
    makeContext(dir, owner, new Map([[owner.id, owner]])));
  assert.deepEqual(tracker.touchedFiles(owner.id), ['output.txt']);
});
