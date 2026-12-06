import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, rm, mkdir, access, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../src/capabilities/workspace/index.js';
import { createOrgCapabilities } from '../src/capabilities/org/index.js';
import { createSnapshotAdapter } from '../src/adapters/snapshot/index.js';
import type { CapabilityContext } from '../src/core/types/index.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) { const dir = await mkdtemp(join(tmpdir(), 'claw-test-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const ctx = (workspace: string, signal = new AbortController().signal): CapabilityContext => ({ workspace, signal, minionId: 'fixture', runtime: {} as any, emit: () => {} });
const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value);

test('file capabilities support exact edit, ranged reads and bounded head-tail output', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300 });
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));
  const written = await call('workspace.write', { path: 'note.txt', content: 'one\ntwo\nthree\n' }) as { lines: number };
  assert.equal(written.lines, 3);
  const ranged = await call('workspace.read', { path: 'note.txt', startLine: 2, endLine: 2 }) as { content: string; endLine: number };
  assert.equal(ranged.content, '2| two\n');
  assert.equal(ranged.endLine, 2);
  const pastEof = await call('workspace.read', { path: 'note.txt', startLine: 10, endLine: 20 }) as { content: string; endLine: number };
  assert.equal(pastEof.content, '');
  assert.equal(pastEof.endLine, 3);
  const edited = await call('workspace.edit', { path: 'note.txt', oldText: 'two', newText: 'changed' }) as { lines: number };
  assert.equal(edited.lines, 3);
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'one\nchanged\nthree\n');
  // Batch edits[] apply atomically in memory; a failing second edit leaves the file untouched.
  await assert.rejects(call('workspace.edit', { path: 'note.txt', edits: [{ oldText: 'one', newText: 'ONE' }, { oldText: 'missing', newText: 'x' }] }));
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'one\nchanged\nthree\n');
  const batchEdited = await call('workspace.edit', { path: 'note.txt', edits: [{ oldText: 'one', newText: 'ONE' }, { oldText: 'three', newText: 'THREE' }] }) as { replacements: number; lines: number };
  assert.equal(batchEdited.replacements, 2);
  assert.equal(batchEdited.lines, 3);
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'ONE\nchanged\nTHREE\n');
  await assert.rejects(call('workspace.edit', { path: 'note.txt', oldText: 'missing', newText: 'bad' }));
  // CRLF-tolerant edit preserves Windows CRLF line endings
  await writeFile(join(dir, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
  await call('workspace.edit', { path: 'crlf.txt', oldText: 'alpha\nbeta', newText: 'alpha\nBETA' });
  assert.equal(await readFile(join(dir, 'crlf.txt'), 'utf8'), 'alpha\r\nBETA\r\ngamma\r\n');
  await writeFile(join(dir, 'large.txt'), 'HEAD-' + 'x'.repeat(10000) + '-TAIL');
  const output = text(await call('workspace.read', { path: 'large.txt' }));
  assert.ok(output.length < 1500); assert.match(output, /HEAD/); assert.match(output, /TAIL/); assert.match(output, /truncat/i);
  const listed = await call('workspace.list', {}) as Record<string, unknown>;
  assert.match(String(listed.entries), /note.txt/);
  assert.equal('content' in listed, false, 'workspace.list must not duplicate entries in content');
  await mkdir(join(dir, '.claw'), { recursive: true });
  await writeFile(join(dir, '.claw', 'events.jsonl'), '{}\n');
  assert.doesNotMatch(text(await call('workspace.list', { recursive: true })), /\.claw/);
  await assert.rejects(call('workspace.write', { path: '.claw/tmp.py', content: 'x' }), /\.git\/\.claw/);
  await assert.rejects(call('workspace.write', { path: '/outside.txt', content: 'x' }), /relative path/i);
  await assert.rejects(call('workspace.read', { path: '.claw/events.jsonl' }), /\.git\/\.claw/);
  await assert.rejects(call('workspace.read', { path: 'later.md' }), /Not found: later\.md\..*reply without tool calls/);
  await assert.rejects(call('workspace.edit', { path: 'later.md', oldText: 'a', newText: 'b' }), /Not found: later\.md/);
  await assert.rejects(call('workspace.list', { path: 'missing-dir' }), /Not found: missing-dir/);
  // workspace.search: literal, caseSensitive, regex, ignores .claw and binary files
  await mkdir(join(dir, 'sub'), { recursive: true });
  await writeFile(join(dir, 'sub', 'code.js'), 'const USD = 0.08;\nconst eur = 0.19;\n');
  await writeFile(join(dir, 'sub', 'bin.dat'), Buffer.from([0, 1, 2, 117, 115, 100]));
  const searchLit = await call('workspace.search', { pattern: 'usd' }) as { matches: string; count: number };
  assert.equal(searchLit.count, 1);
  assert.match(searchLit.matches, /sub\/code\.js:1: const USD = 0\.08;/);
  const searchCase = await call('workspace.search', { pattern: 'usd', caseSensitive: true }) as { count: number };
  assert.equal(searchCase.count, 0);
  const searchRe = await call('workspace.search', { pattern: 'const (USD|eur)', regex: true }) as { count: number };
  assert.equal(searchRe.count, 2);
});

test('ranged reads normalize split CRLF and count an unterminated last line', async t => {
  const dir = await fixture(t);
  const read = createWorkspaceCapabilities({ maxOutputChars: 100 }).find(c => c.name === 'workspace.read')!;
  const file = 'lines.txt';
  // Place CR at the end of the default 64 KiB file stream chunk.
  await writeFile(join(dir, file), 'x'.repeat(65535) + '\r\nlast');
  const first = await read.execute({ path: file, endLine: 1 }, ctx(dir)) as { content: string };
  assert.doesNotMatch(first.content, /\r/);
  const past = await read.execute({ path: file, startLine: 3 }, ctx(dir)) as { content: string; endLine: number };
  assert.equal(past.content, '');
  assert.equal(past.endLine, 2);
});

test('shell truncates stdout/stderr, enforces timeout and accepts abort', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300, commandTimeoutMs: 500 });
  const shell = tools.find(c => c.name === 'workspace.shell')!;
  const output = text(await shell.execute({ command: 'node -e "process.stdout.write(\'HEAD\'+\'x\'.repeat(10000)+\'TAIL\');process.stderr.write(\'ERR\'+\'z\'.repeat(10000))"' }, ctx(dir)));
  assert.ok(output.length < 2500); assert.match(output, /HEAD/); assert.match(output, /TAIL/); assert.match(output, /truncat/i);
  const multi = await shell.execute({ command: 'node -e "\nconsole.log(\'line1\');\nconsole.log(\'line2\');\n"' }, ctx(dir)) as { exitCode: number; stdout: string };
  assert.equal(multi.exitCode, 0);
  assert.match(multi.stdout, /line1[\r\n]+line2/);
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

test('WorkspaceTracker enforces optimistic conflict detection (CAS) across minions and tracks touched files', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'shared.txt'), 'v0\n', 'utf8');
  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const as = (minionId: string) => (name: string, args: Record<string, unknown>) =>
    tools.find(c => c.name === name)!.execute(args, { workspace: dir, signal: new AbortController().signal, minionId, runtime: {} as any, emit: () => {} });

  // Both read v0; minion-a edits to v1.
  await as('minion-a')('workspace.read', { path: 'shared.txt' });
  await as('minion-b')('workspace.read', { path: 'shared.txt' });
  await as('minion-a')('workspace.edit', { path: 'shared.txt', oldText: 'v0', newText: 'v1' });
  // Same writer can write again without friction.
  await as('minion-a')('workspace.edit', { path: 'shared.txt', oldText: 'v1', newText: 'v2' });
  // Stale peer (minion-b) is blocked on both edit and write until it re-reads.
  await assert.rejects(as('minion-b')('workspace.edit', { path: 'shared.txt', oldText: 'v2', newText: 'v3' }), /Conflict:.*modified by minion-a/i);
  await assert.rejects(as('minion-b')('workspace.write', { path: 'shared.txt', content: 'clobber\n' }), /Conflict:.*modified by minion-a/i);
  // After re-reading, minion-b's edit succeeds cleanly.
  await as('minion-b')('workspace.read', { path: 'shared.txt' });
  await as('minion-b')('workspace.edit', { path: 'shared.txt', oldText: 'v2', newText: 'v3' });
  assert.equal(await readFile(join(dir, 'shared.txt'), 'utf8'), 'v3\n');
  assert.deepEqual(tracker.touchedFiles('minion-a'), ['shared.txt']);
  assert.deepEqual(tracker.touchedFiles('minion-b'), ['shared.txt']);
  assert.deepEqual(tracker.touchedFiles('minion-c'), []);
  // Snapshot restore resets conflict tracking so post-rollback edits are not blocked.
  tracker.resetConflicts();
  await as('minion-c')('workspace.write', { path: 'shared.txt', content: 'fresh\n' });
  assert.equal(await readFile(join(dir, 'shared.txt'), 'utf8'), 'fresh\n');
});

test('atomic workspace writes clean up temp files and zero-copy git-shadow preserves CRLF, honours exclude/maxSnapshots GC, and respects AbortSignal', async t => {
  const dir = await fixture(t);
  git(dir, 'init', '-b', 'shadow-opt');
  // Enable autocrlf=true in test repo to prove --no-filters preserves exact CRLF bytes on Windows & POSIX!
  git(dir, 'config', 'core.autocrlf', 'true');
  const tools = createWorkspaceCapabilities();
  const write = tools.find(c => c.name === 'workspace.write')!;
  await write.execute({ path: 'win.txt', content: 'line1\r\nline2\r\n' }, ctx(dir));
  await mkdir(join(dir, 'custom-cache'), { recursive: true });
  await writeFile(join(dir, 'custom-cache', 'skip.bin'), 'ignored-cache');
  const entriesAfterWrite = await readdir(dir);
  assert.equal(entriesAfterWrite.some(name => name.startsWith('.claw-tmp-')), false, 'no temp files left behind');

  const adapter = createSnapshotAdapter(dir, 'git-shadow', { maxSnapshots: 2, exclude: ['custom-cache'] });
  const s1 = await adapter.capture('first');
  await new Promise(resolve => setTimeout(resolve, 15));
  const s2 = await adapter.capture('second');
  await new Promise(resolve => setTimeout(resolve, 15));
  const s3 = await adapter.capture('third');

  // Verify zero duplicate file-* backups inside .claw/snapshots/<s3> when workspace is a Git root!
  const snapFiles = await readdir(join(dir, '.claw', 'snapshots', s3));
  assert.deepEqual(snapFiles, ['manifest.json'], 'git-shadow in Git root must store only manifest.json without duplicate file-* copies');
  // Verify maxSnapshots:2 pruned oldest snapshot s1 while keeping s2 and s3!
  const retained = (await readdir(join(dir, '.claw', 'snapshots'))).sort();
  assert.deepEqual(retained, [s2, s3].sort());

  // Mutate tracked CRLF file and excluded custom-cache, then restore s3
  await writeFile(join(dir, 'win.txt'), 'corrupted\n');
  await writeFile(join(dir, 'custom-cache', 'skip.bin'), 'kept-cache');
  await adapter.restore(s3);
  assert.equal(await readFile(join(dir, 'win.txt'), 'utf8'), 'line1\r\nline2\r\n', 'exact CRLF bytes restored from Git blob');
  assert.equal(await readFile(join(dir, 'custom-cache', 'skip.bin'), 'utf8'), 'kept-cache', 'custom excluded directory untouched');

  // Aborted signal rejects immediately
  const aborted = new AbortController();
  aborted.abort(new Error('cancelled snapshot'));
  await assert.rejects(adapter.capture('aborted', aborted.signal), /cancelled snapshot|abort/i);
});

test('workspace.edit reports batch index and ambiguous match line numbers; workspace.search supports glob filter and skips .venv/target', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));

  await call('workspace.write', { path: 'sample.ts', content: 'const a = 1;\nfoo();\nconst b = 2;\nfoo();\nconst c = 3;\n' });
  await assert.rejects(
    () => call('workspace.edit', { path: 'sample.ts', oldText: 'foo();', newText: 'bar();' }),
    /2 matches at lines 2, 4/,
  );
  await assert.rejects(
    () => call('workspace.edit', {
      path: 'sample.ts',
      edits: [
        { oldText: 'const a = 1;', newText: 'const a = 10;' },
        { oldText: 'missing_text', newText: 'x' },
      ],
    }),
    /edits\[1\]: oldText not found/,
  );

  await call('workspace.write', { path: 'src/app.ts', content: 'export const NEEDLE = 1;\n' });
  await call('workspace.write', { path: 'docs/guide.md', content: 'NEEDLE in markdown\n' });
  await call('workspace.write', { path: '.venv/lib/ignored.ts', content: 'NEEDLE in venv\n' });
  await call('workspace.write', { path: 'target/debug/ignored.rs', content: 'NEEDLE in target\n' });

  const allHits = await call('workspace.search', { pattern: 'NEEDLE' }) as { matches: string; count: number };
  assert.equal(allHits.count, 2, 'should skip .venv and target directories');
  assert.doesNotMatch(allHits.matches, /\.venv|target/);

  const tsOnly = await call('workspace.search', { pattern: 'NEEDLE', glob: '*.ts' }) as { matches: string; count: number };
  assert.equal(tsOnly.count, 1);
  assert.match(tsOnly.matches, /src\/app\.ts:1:/);
  assert.doesNotMatch(tsOnly.matches, /guide\.md/);
});

test('WorkspaceTracker detects shell/external file edits via disk digest CAS and attributes workspace.shell touchedFiles for AcceptanceGate', async t => {
  const dir = await fixture(t);
  const tracker = new WorkspaceTracker();
  const wsTools = createWorkspaceCapabilities({ tracker });
  const orgTools = createOrgCapabilities(undefined, { tracker });
  const conflicts: Array<Record<string, unknown>> = [];

  let gateState: any = { forbiddenPatterns: ['SECRET_FORBIDDEN_MARKER'] };
  const asMinion = (minionId: string) => ({
    ...ctx(dir),
    minionId,
    emit: (ev: any) => { if (ev.type === 'workspace.conflict') conflicts.push(ev.data); },
    runtime: {
      get: () => ({ id: minionId, name: minionId, model: 'm', instructions: '', capabilities: [], status: 'running', history: [] }),
      getGate: () => gateState,
      complete: () => {},
    } as any,
  });

  const runWs = (minionId: string, name: string, args: Record<string, unknown>) =>
    wsTools.find(c => c.name === name)!.execute(args, asMinion(minionId));

  // Initial file written on disk before anyone reads it
  await writeFile(join(dir, 'config.txt'), 'v1\n', 'utf8');

  // Minion A reads config.txt (records SHA-256 digest of "v1\n")
  await runWs('minion-a', 'workspace.read', { path: 'config.txt' });

  // Minion B modifies config.txt AND generates shell-gen.txt via workspace.shell!
  await runWs('minion-b', 'workspace.shell', {
    command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); fs.writeFileSync('config.txt','v2-from-shell\\n'); fs.writeFileSync('shell-gen.txt','SECRET_FORBIDDEN_MARKER\\n');"`,
  });

  assert.deepEqual(tracker.touchedFiles('minion-b'), ['config.txt', 'shell-gen.txt'], 'workspace.shell must attribute created/modified files in tracker');

  // Minion A attempting stale overwrite on config.txt is blocked by CAS!
  await assert.rejects(
    () => runWs('minion-a', 'workspace.write', { path: 'config.txt', content: 'stale-a\n' }),
    /Conflict: "config\.txt" was modified by minion-b/,
  );
  assert.equal(conflicts.length, 1);

  // Even an external process/editor modification (outside workspace.shell) is caught by disk digest CAS!
  await runWs('minion-a', 'workspace.read', { path: 'config.txt' });
  await writeFile(join(dir, 'config.txt'), 'v3-external-ide\n', 'utf8');
  await assert.rejects(
    () => runWs('minion-a', 'workspace.edit', { path: 'config.txt', oldText: 'v3-external-ide', newText: 'nope' }),
    /Conflict: "config\.txt" was modified by workspace\.shell or external process/,
  );

  // Re-reading clears stale digest and allows clean edit
  await runWs('minion-a', 'workspace.read', { path: 'config.txt' });
  await runWs('minion-a', 'workspace.edit', { path: 'config.txt', oldText: 'v3-external-ide', newText: 'v4-clean' });

  // AcceptanceGate forbiddenPatterns catches shell-generated file!
  const completeTool = orgTools.find(c => c.name === 'org.complete')!;
  await assert.rejects(
    () => completeTool.execute({ output: 'try deliver' }, asMinion('minion-b')),
    /forbidden pattern \/SECRET_FORBIDDEN_MARKER\/ matched in shell-gen\.txt:1/,
  );
});
