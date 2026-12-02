import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceCapabilities } from '../src/capabilities/workspace/index.js';
import { createSnapshotAdapter } from '../src/adapters/snapshot/index.js';
import type { CapabilityContext } from '../src/core/types/index.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) { const dir = await mkdtemp(join(tmpdir(), 'claw-test-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const ctx = (workspace: string, signal = new AbortController().signal): CapabilityContext => ({ workspace, signal, minionId: 'fixture', runtime: {} as any, emit: () => {} });
const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value);

test('file capabilities support exact edit, ranged reads and bounded head-tail output', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300 });
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));
  await call('workspace.write', { path: 'note.txt', content: 'one\ntwo\nthree\n' });
  assert.match(text(await call('workspace.read', { path: 'note.txt', startLine: 2, endLine: 2 })), /two/);
  await call('workspace.edit', { path: 'note.txt', oldText: 'two', newText: 'changed' });
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'one\nchanged\nthree\n');
  await assert.rejects(call('workspace.edit', { path: 'note.txt', oldText: 'missing', newText: 'bad' }));
  await writeFile(join(dir, 'large.txt'), 'HEAD-' + 'x'.repeat(10000) + '-TAIL');
  const output = text(await call('workspace.read', { path: 'large.txt' }));
  assert.ok(output.length < 1500); assert.match(output, /HEAD/); assert.match(output, /TAIL/); assert.match(output, /truncat/i);
  assert.match(text(await call('workspace.list', {})), /note.txt/);
  await mkdir(join(dir, '.claw'), { recursive: true });
  await writeFile(join(dir, '.claw', 'events.jsonl'), '{}\n');
  assert.doesNotMatch(text(await call('workspace.list', { recursive: true })), /\.claw/);
  await assert.rejects(call('workspace.write', { path: '.claw/tmp.py', content: 'x' }), /\.git\/\.claw/);
  await assert.rejects(call('workspace.read', { path: '.claw/events.jsonl' }), /\.git\/\.claw/);
  await assert.rejects(call('workspace.read', { path: 'later.md' }), /Not found: later\.md\..*reply without tool calls/);
  await assert.rejects(call('workspace.edit', { path: 'later.md', oldText: 'a', newText: 'b' }), /Not found: later\.md/);
  await assert.rejects(call('workspace.list', { path: 'missing-dir' }), /Not found: missing-dir/);
});

test('shell truncates stdout/stderr, enforces timeout and accepts abort', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300, commandTimeoutMs: 500 });
  const shell = tools.find(c => c.name === 'workspace.shell')!;
  const output = text(await shell.execute({ command: 'node -e "process.stdout.write(\'HEAD\'+\'x\'.repeat(10000)+\'TAIL\');process.stderr.write(\'ERR\'+\'z\'.repeat(10000))"' }, ctx(dir)));
  assert.ok(output.length < 2500); assert.match(output, /HEAD/); assert.match(output, /TAIL/); assert.match(output, /truncat/i);
  const started = Date.now();
  try { const timed = await shell.execute({ command: 'node -e "setInterval(()=>{},1000)"', timeoutMs: 100 }, ctx(dir)); assert.match(text(timed), /timed|timeout|abort|signal|kill/i); }
  catch (error) { assert.match(String(error), /timed|timeout|abort|signal|kill/i); }
  assert.ok(Date.now() - started < 5000, 'timeout must terminate process');
  const controller = new AbortController(); controller.abort();
  try { const aborted = await shell.execute({ command: 'node -e "setInterval(()=>{},1000)"' }, ctx(dir, controller.signal)); assert.match(text(aborted), /abort|signal|kill/i); }
  catch (error) { assert.match(String(error), /abort|signal|kill/i); }
});

test('git-shadow captures/restores tracked, dirty and untracked files without branch/index changes', async t => {
  const dir = await fixture(t); git(dir, 'init', '-b', 'fixture-main');
  await writeFile(join(dir, 'tracked.txt'), 'base'); git(dir, 'add', 'tracked.txt');
  git(dir, '-c', 'user.name=Offline Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture baseline');
  await writeFile(join(dir, 'tracked.txt'), 'staged'); git(dir, 'add', 'tracked.txt');
  await writeFile(join(dir, 'tracked.txt'), 'unstaged original');
  await writeFile(join(dir, 'untracked.txt'), 'keep me');
  await writeFile(join(dir, '.env'), 'DO_NOT_CAPTURE=original');
  const index = await readFile(join(dir, '.git', 'index')); const head = git(dir, 'rev-parse', 'HEAD'); const branch = git(dir, 'symbolic-ref', 'HEAD');
  const adapter = createSnapshotAdapter(dir, 'git-shadow'); const id = await adapter.capture('original');
  assert.deepEqual(await readFile(join(dir, '.git', 'index')), index);
  await writeFile(join(dir, 'tracked.txt'), 'changed'); await rm(join(dir, 'untracked.txt')); await writeFile(join(dir, 'new.txt'), 'delete me');
  await writeFile(join(dir, '.env'), 'DO_NOT_CAPTURE=changed');
  assert.match(await adapter.diff(id), /tracked.txt|untracked.txt|new.txt/);
  await adapter.restore(id);
  assert.equal(await readFile(join(dir, 'tracked.txt'), 'utf8'), 'unstaged original');
  assert.equal(await readFile(join(dir, 'untracked.txt'), 'utf8'), 'keep me');
  await assert.rejects(access(join(dir, 'new.txt')));
  assert.equal(await readFile(join(dir, '.env'), 'utf8'), 'DO_NOT_CAPTURE=changed');
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head); assert.equal(git(dir, 'symbolic-ref', 'HEAD'), branch);
  assert.deepEqual(await readFile(join(dir, '.git', 'index')), index);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD'), '1');
});

test('snapshots support unborn Git, non-Git fallback and explicit noop', async t => {
  const dir = await fixture(t); git(dir, 'init', '-b', 'unborn');
  await writeFile(join(dir, 'a.txt'), 'before'); git(dir, 'add', 'a.txt');
  const index = await readFile(join(dir, '.git', 'index')); const adapter = createSnapshotAdapter(dir, 'git-shadow');
  const id = await adapter.capture(); await writeFile(join(dir, 'a.txt'), 'after'); await adapter.restore(id);
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'before'); assert.deepEqual(await readFile(join(dir, '.git', 'index')), index);
  const plain = await fixture(t); await writeFile(join(plain, 'plain.txt'), 'original');
  const fallback = createSnapshotAdapter(plain, 'git-shadow'); const fid = await fallback.capture();
  await writeFile(join(plain, 'plain.txt'), 'changed'); await fallback.restore(fid); assert.equal(await readFile(join(plain, 'plain.txt'), 'utf8'), 'original');
  const noop = createSnapshotAdapter(plain, 'noop'); const nid = await noop.capture(); await writeFile(join(plain, 'plain.txt'), 'kept'); await noop.restore(nid);
  assert.equal(await readFile(join(plain, 'plain.txt'), 'utf8'), 'kept'); assert.equal(typeof await noop.diff(nid), 'string');
});
