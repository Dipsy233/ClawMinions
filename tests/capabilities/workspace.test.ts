import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile, rm, mkdir, access, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { BoundedText, buildWorkspaceOverview, cleanShellOutput, createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';
import { CleanShellBuffer } from '../../src/capabilities/workspace/text.js';
import { createAttachmentStore } from '../../src/adapters/attachments/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createSnapshotAdapter } from '../../src/adapters/snapshot/index.js';
import type { AttachmentRef, CapabilityContext } from '../../src/core/types/index.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) { const dir = await mkdtemp(join(tmpdir(), 'claw-test-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
const git = (dir: string, ...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const ctx = (workspace: string, signal = new AbortController().signal): CapabilityContext => ({ workspace, signal, minionId: 'fixture', runtime: {} as any, emit: () => {} });
const text = (value: unknown): string => typeof value === 'string' ? value : JSON.stringify(value);

test('file capabilities support exact edit, ranged reads and bounded head-tail output', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300 });
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));
  const written = await call('write', { path: 'note.txt', content: 'one\ntwo\nthree\n' }) as { lines: number };
  assert.equal(written.lines, 3);
  const first = await call('read', { path: 'note.txt', startLine: 1, endLine: 1, force: false }) as { content: string };
  assert.equal(first.content, '1| one\n');
  const ranged = await call('read', { path: 'note.txt', startLine: 2, endLine: 2 }) as { content: string; endLine: number };
  assert.equal(ranged.content, '2| two\n');
  assert.equal(ranged.endLine, 2);
  await writeFile(join(dir, 'pixel.png'), Buffer.from('89504e470d0a1a0a0000000049454e44', 'hex'));
  const image = await call('read', { path: 'pixel.png' }) as { kind: string; content: string; contentParts: Array<{ type: string; ref?: AttachmentRef }> };
  assert.equal(image.kind, 'content');
  assert.match(image.content, /image\/png/);
  assert.equal(image.contentParts[1]?.type, 'image_ref');
  assert.equal(image.contentParts[1]?.ref?.uri, 'pixel.png');
  assert.equal(image.contentParts[1]?.ref?.mime, 'image/png');
  assert.equal(image.contentParts[1]?.ref?.kind, 'workspace');
  const repeatedImage = await call('read', { path: 'pixel.png' }) as { unchanged?: boolean; content: string };
  assert.equal(repeatedImage.unchanged, true);
  assert.match(repeatedImage.content, /Image unchanged/);
  const forcedImage = await call('read', { path: 'pixel.png', force: true }) as { kind: string; contentParts: Array<{ type: string }> };
  assert.equal(forcedImage.kind, 'content');
  assert.equal(forcedImage.contentParts[1]?.type, 'image_ref');
  // Line arguments apply only to text. They neither slice an image nor change its cache key.
  assert.deepEqual(await call('read', { path: 'pixel.png', startLine: 2 }), repeatedImage);
  assert.deepEqual(await call('read', { path: 'pixel.png', startLine: 2, endLine: 3, force: true }), image);
  await writeFile(join(dir, 'broken.png'), 'not an image');
  await assert.rejects(call('read', { path: 'broken.png' }), /Unsupported or invalid image/);
  for (const [filename, header, mime] of [
    ['photo.bin', 'ffd8ffe000104a464946', 'image/jpeg'],
    ['anim.gif', '47494638396101000100', 'image/gif'],
    ['picture.webp', '524946460400000057454250', 'image/webp'],
  ]) {
    await writeFile(join(dir, filename!), Buffer.from(header!, 'hex'));
    const media = await call('read', { path: filename }) as { contentParts: Array<{ type: string; ref?: AttachmentRef }> };
    assert.equal(media.contentParts[1]?.type, 'image_ref');
    assert.equal(media.contentParts[1]?.ref?.mime, mime);
  }
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(oversized);
  await writeFile(join(dir, 'huge.png'), oversized);
  await assert.rejects(call('read', { path: 'huge.png' }), /Image is too large/);
  await writeFile(join(dir, 'pixel.png'), 'changed externally');
  await assert.rejects(call('write', { path: 'pixel.png', content: 'clobber' }), /Conflict:/);
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(tools.find(c => c.name === 'read')!.execute({ path: 'pixel.png' }, ctx(dir, aborted.signal)), /abort/i);
  const pastEof = await call('read', { path: 'note.txt', startLine: 10, endLine: 20 }) as { content: string; endLine: number };
  assert.equal(pastEof.content, '');
  assert.equal(pastEof.endLine, 3);
  const edited = await call('edit', { path: 'note.txt', oldText: 'two', newText: 'changed' }) as { lines: number };
  assert.equal(edited.lines, 3);
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'one\nchanged\nthree\n');
  // Batch edits[] apply atomically in memory; a failing second edit leaves the file untouched.
  await assert.rejects(call('edit', { path: 'note.txt', edits: [{ oldText: 'one', newText: 'ONE' }, { oldText: 'missing', newText: 'x' }] }));
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'one\nchanged\nthree\n');
  const batchEdited = await call('edit', { path: 'note.txt', edits: [{ oldText: 'one', newText: 'ONE' }, { oldText: 'three', newText: 'THREE' }] }) as { replacements: number; lines: number };
  assert.equal(batchEdited.replacements, 2);
  assert.equal(batchEdited.lines, 3);
  assert.equal(await readFile(join(dir, 'note.txt'), 'utf8'), 'ONE\nchanged\nTHREE\n');
  await assert.rejects(call('edit', { path: 'note.txt', oldText: 'missing', newText: 'bad' }));
  // CRLF-tolerant edit preserves Windows CRLF line endings
  await writeFile(join(dir, 'crlf.txt'), 'alpha\r\nbeta\r\ngamma\r\n');
  await call('edit', { path: 'crlf.txt', oldText: 'alpha\nbeta', newText: 'alpha\nBETA' });
  assert.equal(await readFile(join(dir, 'crlf.txt'), 'utf8'), 'alpha\r\nBETA\r\ngamma\r\n');
  await writeFile(join(dir, 'large.txt'), 'HEAD-' + 'x'.repeat(10000) + '-TAIL');
  for (const limit of [1, 2, 7, 32]) {
    const bounded = new BoundedText(limit);
    let full = '';
    for (const part of ['abcdef', ...'0123456789'.repeat(10), 'x'.repeat(77), 'end']) {
      full += part;
      bounded.add(part);
      const expected = full.length <= limit ? full : full.slice(0, Math.ceil(limit / 2))
        + `\n\n[... ${full.length - limit} characters omitted ...]\n` + full.slice(full.length - Math.floor(limit / 2))
        + '\n[Output truncated. hint]';
      assert.equal(bounded.text('hint'), expected);
    }
  }
  const output = text(await call('read', { path: 'large.txt' }));
  assert.ok(output.length < 1500); assert.match(output, /HEAD/); assert.match(output, /TAIL/); assert.match(output, /truncat/i);
  const listed = await call('ls', {}) as Record<string, unknown>;
  assert.match(String(listed.entries), /note.txt/);
  assert.equal('content' in listed, false, 'workspace.list must not duplicate entries in content');
  await mkdir(join(dir, '.claw'), { recursive: true });
  await writeFile(join(dir, '.claw', 'events.jsonl'), '{}\n');
  assert.doesNotMatch(text(await call('ls', { recursive: true })), /\.claw/);
  await assert.rejects(call('write', { path: '.claw/tmp.py', content: 'x' }), /\.git\/\.claw/);
  await assert.rejects(call('write', { path: '/outside.txt', content: 'x' }), /relative path/i);
  await assert.rejects(call('read', { path: '.claw/events.jsonl' }), /\.git\/\.claw/);
  await assert.rejects(call('read', { path: 'later.md' }), /Not found: later\.md\..*wait.*sleep.*instead of polling/);
  await assert.rejects(call('edit', { path: 'later.md', oldText: 'a', newText: 'b' }), /Not found: later\.md/);
  await assert.rejects(call('ls', { path: 'missing-dir' }), /Not found: missing-dir/);
  // workspace.search: literal, caseSensitive, regex, ignores .claw and binary files
  await mkdir(join(dir, 'sub'), { recursive: true });
  await writeFile(join(dir, 'sub', 'code.js'), 'const USD = 0.08;\nconst eur = 0.19;\n');
  await writeFile(join(dir, 'sub', 'bin.dat'), Buffer.from([0, 1, 2, 117, 115, 100]));
  const searchLit = await call('search', { pattern: 'usd' }) as { matches: string; count: number };
  assert.equal(searchLit.count, 1);
  assert.match(searchLit.matches, /sub\/code\.js:1: const USD = 0\.08;/);
  const searchCase = await call('search', { pattern: 'usd', caseSensitive: true }) as { count: number };
  assert.equal(searchCase.count, 0);
  const searchRe = await call('search', { pattern: 'const (USD|eur)', regex: true }) as { count: number };
  assert.equal(searchRe.count, 2);
});

test('ranged reads normalize split CRLF and count an unterminated last line', async t => {
  const dir = await fixture(t);
  const read = createWorkspaceCapabilities({ maxOutputChars: 100 }).find(c => c.name === 'read')!;
  const file = 'lines.txt';
  // Place CR at the end of the default 64 KiB file stream chunk.
  await writeFile(join(dir, file), 'x'.repeat(65535) + '\r\nlast');
  const first = await read.execute({ path: file, endLine: 1 }, ctx(dir)) as { content: string };
  assert.doesNotMatch(first.content, /\r|narrower range/);
  assert.match(first.content, /Line 1 exceeds the 100-character output limit.*alone cannot show it in full/);
  const past = await read.execute({ path: file, startLine: 3 }, ctx(dir)) as { content: string; endLine: number };
  assert.equal(past.content, '');
  assert.equal(past.endLine, 2);
  await writeFile(join(dir, file), 'x'.repeat(65535) + '船🌊\r\nlast');
  const split = await read.execute({ path: file }, ctx(dir)) as { content: string };
  assert.match(split.content, /船🌊\n2\| last\n\[Output truncated/);
  assert.doesNotMatch(split.content, /�/);
  assert.match(split.content, /Use startLine\/endLine for a narrower range/);
});

test('shell truncates stdout/stderr, enforces timeout and accepts abort', async t => {
  const dir = await fixture(t); const tools = createWorkspaceCapabilities({ maxOutputChars: 300, commandTimeoutMs: 500 });
  const shell = tools.find(c => c.name === 'shell')!;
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

test('shell pre-launch cancellation rejects its reason without starting the command', async t => {
  const dir = await fixture(t);
  const shell = createWorkspaceCapabilities().find(c => c.name === 'shell')!;
  await writeFile(join(dir, 'marker.cjs'), "require('node:fs').writeFileSync('started', '')");
  for (const beforeInvoke of [true, false]) {
    const controller = new AbortController();
    const reason = new Error(`Cancelled ${beforeInvoke ? 'before invocation' : 'during baseline'}`);
    if (beforeInvoke) controller.abort(reason);
    const pending = shell.execute({ command: 'node marker.cjs' }, ctx(dir, controller.signal));
    // snapshotShellFiles first awaits realpath, so this cancels before runShell starts.
    if (!beforeInvoke) controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    await assert.rejects(access(join(dir, 'started')), { code: 'ENOENT' });
  }
});

test('shell timeout and in-flight abort reap the command and its worker before returning', async t => {
  const dir = await fixture(t);
  const shell = createWorkspaceCapabilities().find(c => c.name === 'shell')!;
  // Even if cleanup regresses, the fixture processes have finite lifetimes.
  await writeFile(join(dir, 'parent.cjs'), `
    const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 20000)']);
    const pids = process.pid + ' ' + worker.pid;
    process.stdout.write(pids + '\\n', () => require('node:fs').writeFileSync(process.argv[2], pids));
  `);
  for (const abort of [false, true]) {
    const controller = new AbortController();
    const readyFile = `ready-${abort}.txt`;
    // Only advance the timeout after both real OS processes have started.
    if (!abort) t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = shell.execute({ command: `node parent.cjs ${readyFile}`, timeoutMs: abort ? 6000 : 1200 }, ctx(dir, controller.signal));
    void pending.catch(() => {}); // Readiness may fail before the result is awaited.
    let poll: NodeJS.Timeout | undefined;
    try {
      const started = Date.now();
      const ready = new Promise<string>((resolve, reject) => {
        // setInterval and Date are real, independently bounding the readiness wait.
        poll = setInterval(() => {
          if (Date.now() - started >= 6000) return reject(new Error('Command and worker did not become ready'));
          void readFile(join(dir, readyFile), 'utf8').then(pids => {
            if (/^\d+ \d+$/.test(pids)) resolve(pids);
          }, error => {
            if (error.code !== 'ENOENT') reject(error);
          });
        }, 20);
      });
      const pids = await Promise.race([ready, pending.then(() => { throw new Error('Command exited before becoming ready'); })]);
      clearInterval(poll);
      assert.match(pids, /^\d+ \d+$/);
      for (const pid of pids.split(' ').map(Number)) assert.doesNotThrow(() => process.kill(pid, 0), `PID ${pid} was not running before cancellation`);
      const cancelledAt = Date.now();
      if (abort) controller.abort();
      else {
        t.mock.timers.tick(1200);
        // killProcessTree completion and its pipe-cleanup fallback need real timers.
        t.mock.timers.reset();
      }
      const result = await pending as { timedOut: boolean; aborted: boolean; stdout: string };
      assert.ok(Date.now() - cancelledAt < 5000, 'cancellation must reap processes before their natural exit');
      assert.equal(result.aborted, abort);
      assert.equal(result.timedOut, !abort);
      assert.equal(result.stdout.trim(), pids);
      for (const pid of pids.split(' ').map(Number)) {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `PID ${pid} survived cancellation`);
      }
    } finally {
      clearInterval(poll);
      if (!abort) t.mock.timers.reset();
      controller.abort();
      await pending.catch(() => {});
    }
  }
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
  const fallback = createSnapshotAdapter(plain, 'git-shadow', { maxSnapshots: 1 }); const fid = await fallback.capture();
  // Capture must not publish a manifest load() cannot read, or prune the last valid snapshot.
  await assert.rejects(fallback.capture('中'.repeat(6 * 1024 * 1024)), /manifest.*16 MiB/);
  assert.deepEqual(await readdir(join(plain, '.clawminions', 'snapshots')), [fid]);
  await writeFile(join(plain, 'plain.txt'), 'changed'); await fallback.restore(fid); assert.equal(await readFile(join(plain, 'plain.txt'), 'utf8'), 'original');
  const noop = createSnapshotAdapter(plain, 'noop'); const nid = await noop.capture(); await writeFile(join(plain, 'plain.txt'), 'kept'); await noop.restore(nid);
  assert.equal(await readFile(join(plain, 'plain.txt'), 'utf8'), 'kept'); assert.equal(typeof await noop.diff(nid), 'string');
});

test('scoped restore uses the same keys for lookup and validation and preserves unrelated files', async t => {
  for (const useGit of [false, true]) {
    const dir = await fixture(t);
    if (useGit) git(dir, 'init', '-q');
    await mkdir(join(dir, 'Src'));
    const file = join(dir, 'Src', 'A.txt');
    await writeFile(file, 'before');
    const adapter = createSnapshotAdapter(dir, 'git-shadow');
    const id = await adapter.capture();
    await writeFile(file, 'after');
    await writeFile(join(dir, 'new.txt'), 'delete');
    await writeFile(join(dir, 'peer.txt'), 'keep');
    await writeFile(join(dir, ' peer.txt'), 'delete');
    await adapter.restore(id, undefined, []);
    assert.equal(await readFile(file, 'utf8'), 'after');
    if (process.platform === 'win32') {
      await assert.rejects(adapter.restore(id, undefined, ['Src/A.txt.']), /Unsafe snapshot path/);
    }
    const alias = process.platform === 'win32' ? 'src/a.txt' : 'Src/A.txt';
    await adapter.restore(id, undefined, [`./${alias}`, alias, 'new.txt', ' peer.txt']);
    assert.equal(await readFile(file, 'utf8'), 'before');
    assert.equal(await readFile(join(dir, 'peer.txt'), 'utf8'), 'keep');
    await assert.rejects(access(join(dir, 'new.txt')), { code: 'ENOENT' });
    await assert.rejects(access(join(dir, ' peer.txt')), { code: 'ENOENT' });
  }
});

test('scoped restore validates all parent directories before changing files', async t => {
  const dir = await fixture(t);
  const other = await fixture(t);
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'file.txt'), 'base');
  const adapter = createSnapshotAdapter(dir, 'git-shadow');
  const id = await adapter.capture();
  await rm(join(dir, 'src'), { recursive: true });
  await symlink(other, join(dir, 'src'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(join(dir, 'new.txt'), 'local');
  await writeFile(join(other, 'file.txt'), 'other');
  await assert.rejects(adapter.restore(id, undefined, ['new.txt', 'src/file.txt']), /parent/i);
  assert.equal(await readFile(join(other, 'file.txt'), 'utf8'), 'other');
  assert.equal(await readFile(join(dir, 'new.txt'), 'utf8'), 'local');
});

test('write/edit enforce logical and resolved scope; aliases share CAS and touched files', async t => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'src'));
  await writeFile(join(dir, 'src', 'app.ts'), 'original');
  await symlink(join(dir, 'src'), join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const owner = ctx(dir);
  const peer = { ...ctx(dir), minionId: 'peer' };
  const writablePaths = ['alias/'];
  owner.runtime = { get: () => ({ writablePaths }), getGate: () => ({ protectedPaths: ['src/locked.ts'] }) } as any;
  const call = (name: string, args: Record<string, unknown>, context = owner) => tools.find(c => c.name === name)!.execute(args, context);

  await assert.rejects(call('write', { path: 'alias/new/file.ts', content: 'no' }), /Write scope violation: "src\/new\/file.ts"/);
  await assert.rejects(call('edit', { path: 'alias/app.ts', oldText: 'original', newText: 'no' }), /Write scope violation/);
  writablePaths.push('src/', '!*.test.ts', '!alias/private');
  await assert.rejects(call('write', { path: 'alias/locked.ts', content: 'no' }), /Protected path violation/);
  await assert.rejects(call('write', { path: 'alias/private/x.ts', content: 'no' }), /Write scope violation/);
  await assert.rejects(call('write', { path: 'src/sub/app.test.ts', content: 'no' }), /Write scope violation/);
  await call('write', { path: 'alias/new/file.ts', content: 'ok' });
  await assert.rejects(call('write', { path: 'src/new/file.ts', content: 'clobber' }, peer), /Conflict/);
  await call('read', { path: 'alias/new/file.ts' }, peer);
  await call('edit', { path: 'src/new/file.ts', oldText: 'ok', newText: 'updated' }, peer);
  assert.deepEqual(tracker.touchedFiles(owner.minionId), ['src/new/file.ts']);
  assert.equal(await readFile(join(dir, 'alias', 'new', 'file.ts'), 'utf8'), 'updated');
});

test('text edits preserve CRLF and punctuation outside fuzzy matches, including repeated hits', async t => {
  const dir = await fixture(t);
  const edit = createWorkspaceCapabilities().find(c => c.name === 'edit')!;
  const file = join(dir, 'note.md');
  await writeFile(file, '“intro” — “old” then “old”   \r\nend\r\n');
  await edit.execute({ path: 'note.md', oldText: '"old"', newText: 'new', replaceAll: true }, ctx(dir));
  await edit.execute({ path: 'note.md', oldText: 'end', newText: 'line\nend' }, ctx(dir));
  assert.equal(await readFile(file, 'utf8'), '“intro” — new then new\r\nline\r\nend\r\n');
});

test('shell handles CRLF and progress frames split across stream chunks', () => {
  const raw = 'first\r\n\x1b[32msecond\x1b[0m\r\nprogress\rdone\r\nreset\r\r\nlast';
  for (let i = 1; i < raw.length; i++) {
    const output = new CleanShellBuffer(100);
    output.add(raw.slice(0, i));
    output.add(raw.slice(i));
    assert.equal(output.text(), cleanShellOutput(raw), `chunk split at ${i}`);
  }
  for (const suffix of ['\r\nend', '\rreset\nend', 'end']) {
    const line = 'abcdefghij'.repeat(1024);
    const output = new CleanShellBuffer(15);
    const expected = new BoundedText(15);
    for (const chunk of ['a\n', line, line, suffix]) output.add(chunk);
    expected.add(cleanShellOutput(`a\n${line}${line}${suffix}`));
    assert.equal(output.text(), expected.text());
  }
});

test('WorkspaceTracker enforces optimistic conflict detection (CAS) across minions and tracks touched files', async t => {
  const dir = await fixture(t);
  await writeFile(join(dir, 'shared.txt'), 'v0\n', 'utf8');
  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const as = (minionId: string) => (name: string, args: Record<string, unknown>) =>
    tools.find(c => c.name === name)!.execute(args, { workspace: dir, signal: new AbortController().signal, minionId, runtime: {} as any, emit: () => {} });

  // Both read v0; minion-a edits to v1.
  await as('minion-a')('read', { path: 'shared.txt' });
  await as('minion-b')('read', { path: 'shared.txt' });
  await as('minion-a')('edit', { path: 'shared.txt', oldText: 'v0', newText: 'v1' });
  // Same writer can write again without friction.
  await as('minion-a')('edit', { path: 'shared.txt', oldText: 'v1', newText: 'v2' });
  // Stale peer (minion-b) is blocked on both edit and write until it re-reads.
  await assert.rejects(as('minion-b')('edit', { path: 'shared.txt', oldText: 'v2', newText: 'v3' }), /Conflict:.*modified by minion-a/i);
  await assert.rejects(as('minion-b')('write', { path: 'shared.txt', content: 'clobber\n' }), /Conflict:.*modified by minion-a/i);
  // After re-reading, minion-b's edit succeeds cleanly.
  await as('minion-b')('read', { path: 'shared.txt' });
  await as('minion-b')('edit', { path: 'shared.txt', oldText: 'v2', newText: 'v3' });
  assert.equal(await readFile(join(dir, 'shared.txt'), 'utf8'), 'v3\n');
  assert.deepEqual(tracker.touchedFiles('minion-a'), ['shared.txt']);
  assert.deepEqual(tracker.touchedFiles('minion-b'), ['shared.txt']);
  assert.deepEqual(tracker.touchedFiles('minion-c'), []);
  // Snapshot restore resets conflict tracking so post-rollback edits are not blocked.
  tracker.resetConflicts();
  await as('minion-c')('write', { path: 'shared.txt', content: 'fresh\n' });
  assert.equal(await readFile(join(dir, 'shared.txt'), 'utf8'), 'fresh\n');

  // Above the byte-hashing threshold the next CAS uses a stat fingerprint, not SHA-256.
  await as('minion-c')('write', { path: 'large.txt', content: 'é'.repeat(8 * 1024 * 1024 + 1) });
  await assert.rejects(as('minion-c')('edit', { path: 'large.txt', oldText: 'x', newText: 'y' }), /16 MiB limit/);
  await as('minion-c')('write', { path: 'large.txt', content: 'small' });
  assert.equal(await readFile(join(dir, 'large.txt'), 'utf8'), 'small');
});

test('atomic workspace writes clean up temp files and zero-copy git-shadow preserves CRLF, honours exclude/maxSnapshots GC, and respects AbortSignal', async t => {
  const dir = await fixture(t);
  git(dir, 'init', '-b', 'shadow-opt');
  // Enable autocrlf=true in test repo to prove --no-filters preserves exact CRLF bytes on Windows & POSIX!
  git(dir, 'config', 'core.autocrlf', 'true');
  const tools = createWorkspaceCapabilities();
  const write = tools.find(c => c.name === 'write')!;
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

  // Verify zero duplicate file-* backups inside .clawminions/snapshots/<s3> when workspace is a Git root!
  const snapFiles = await readdir(join(dir, '.clawminions', 'snapshots', s3));
  assert.deepEqual(snapFiles, ['manifest.json'], 'git-shadow in Git root must store only manifest.json without duplicate file-* copies');
  // Verify maxSnapshots:2 pruned oldest snapshot s1 while keeping s2 and s3!
  const retained = (await readdir(join(dir, '.clawminions', 'snapshots'))).sort();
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

test('workspace.search preserves blank lines, CRLF and final line numbers under a shared match limit', async t => {
  const dir = await fixture(t);
  const search = createWorkspaceCapabilities().find(c => c.name === 'search')!;
  await writeFile(join(dir, 'lines.txt'), 'first\r\n\r\nlast\n');
  assert.deepEqual(await search.execute({ pattern: '^$', regex: true }, ctx(dir)), {
    matches: 'lines.txt:2: \nlines.txt:4: \n', count: 2, truncated: false,
  });
  await writeFile(join(dir, 'more.txt'), 'more\nfinal');
  // Whichever file the directory yields first, cap the second one after its first hit.
  const result = await search.execute({ pattern: '.+', regex: true, maxMatches: 3 }, ctx(dir)) as { matches: string };
  const matches = result.matches.startsWith('lines.txt:')
    ? 'lines.txt:1: first\nlines.txt:3: last\nmore.txt:1: more\n'
    : 'more.txt:1: more\nmore.txt:2: final\nlines.txt:1: first\n';
  assert.deepEqual(result, { matches, count: 3, truncated: true });
});

test('workspace.edit reports batch index and ambiguous match line numbers; workspace.search supports glob filter and skips .venv/target', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));

  await call('write', { path: 'sample.ts', content: 'const a = 1;\nfoo();\nconst b = 2;\nfoo();\nconst c = 3;\n' });
  await assert.rejects(
    () => call('edit', { path: 'sample.ts', oldText: 'foo();', newText: 'bar();' }),
    /2 matches at lines 2, 4/,
  );
  await assert.rejects(
    () => call('edit', {
      path: 'sample.ts',
      edits: [
        { oldText: 'const a = 1;', newText: 'const a = 10;' },
        { oldText: 'missing_text', newText: 'x' },
      ],
    }),
    /edits\[1\]: oldText not found/,
  );

  await call('write', { path: 'src/app.ts', content: 'export const NEEDLE = 1;\n' });
  await call('write', { path: 'docs/guide.md', content: 'NEEDLE in markdown\n' });
  await call('write', { path: '.venv/lib/ignored.ts', content: 'NEEDLE in venv\n' });
  await call('write', { path: 'target/debug/ignored.rs', content: 'NEEDLE in target\n' });

  const allHits = await call('search', { pattern: 'NEEDLE' }) as { matches: string; count: number };
  assert.equal(allHits.count, 2, 'should skip .venv and target directories');
  assert.doesNotMatch(allHits.matches, /\.venv|target/);

  const tsOnly = await call('search', { pattern: 'NEEDLE', glob: '*.ts' }) as { matches: string; count: number };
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
  await runWs('minion-a', 'read', { path: 'config.txt' });

  // Minion B modifies config.txt AND generates shell-gen.txt via workspace.shell!
  await runWs('minion-b', 'shell', {
    command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); fs.writeFileSync('config.txt','v2-from-shell\\n'); fs.writeFileSync('shell-gen.txt','SECRET_FORBIDDEN_MARKER\\n');"`,
  });

  assert.deepEqual(tracker.touchedFiles('minion-b'), ['config.txt', 'shell-gen.txt'], 'workspace.shell must attribute created/modified files in tracker');

  // Minion A attempting stale overwrite on config.txt is blocked by CAS!
  await assert.rejects(
    () => runWs('minion-a', 'write', { path: 'config.txt', content: 'stale-a\n' }),
    /Conflict: "config\.txt" was modified by minion-b/,
  );
  assert.equal(conflicts.length, 1);

  // Even an external process/editor modification (outside workspace.shell) is caught by disk digest CAS!
  await runWs('minion-a', 'read', { path: 'config.txt' });
  await writeFile(join(dir, 'config.txt'), 'v3-external-ide\n', 'utf8');
  await assert.rejects(
    () => runWs('minion-a', 'edit', { path: 'config.txt', oldText: 'v3-external-ide', newText: 'nope' }),
    /Conflict: "config\.txt" was modified by shell or external process/,
  );

  // Re-reading clears stale digest and allows clean edit
  await runWs('minion-a', 'read', { path: 'config.txt' });
  await runWs('minion-a', 'edit', { path: 'config.txt', oldText: 'v3-external-ide', newText: 'v4-clean' });
  assert.ok(tracker.touchedFiles('minion-b').includes('shell-gen.txt'));
});

test('workspace.edit supports zero-re-copy line-range edits, non-overlapping batches, insert/delete, and CRLF preservation', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));

  await call('write', { path: 'code.ts', content: 'line1\nline2\nline3\nline4\nline5\n' });
  // Replace lines 2..3 without repeating oldText
  const r1 = await call('edit', { path: 'code.ts', startLine: 2, endLine: 3, newText: 'TWO\nTHREE' }) as { replacements: number; lines: number };
  assert.equal(r1.replacements, 1);
  assert.equal(r1.lines, 5);
  assert.equal(await readFile(join(dir, 'code.ts'), 'utf8'), 'line1\nTWO\nTHREE\nline4\nline5\n');

  // Pure insertion (endLine = startLine - 1) and deletion (newText = "")
  await call('edit', { path: 'code.ts', startLine: 2, endLine: 1, newText: 'INSERTED' });
  assert.equal(await readFile(join(dir, 'code.ts'), 'utf8'), 'line1\nINSERTED\nTWO\nTHREE\nline4\nline5\n');
  await call('edit', { path: 'code.ts', startLine: 2, endLine: 2, newText: '' });
  assert.equal(await readFile(join(dir, 'code.ts'), 'utf8'), 'line1\nTWO\nTHREE\nline4\nline5\n');

  // Batch pure line-range edits apply bottom-to-top using original line numbers (no manual offset math!)
  const batch = await call('edit', {
    path: 'code.ts',
    edits: [
      { startLine: 1, endLine: 1, newText: 'HEADER_A\nHEADER_B' },
      { startLine: 5, endLine: 5, newText: 'FOOTER' },
    ],
  }) as { replacements: number; lines: number };
  assert.equal(batch.replacements, 2);
  assert.equal(batch.lines, 6);
  assert.equal(await readFile(join(dir, 'code.ts'), 'utf8'), 'HEADER_A\nHEADER_B\nTWO\nTHREE\nline4\nFOOTER\n');

  // Reject overlapping ranges, out-of-bounds, and ambiguous oldText+startLine
  await assert.rejects(
    () => call('edit', { path: 'code.ts', edits: [{ startLine: 1, endLine: 3, newText: 'x' }, { startLine: 3, endLine: 4, newText: 'y' }] }),
    /overlaps/,
  );
  await assert.rejects(() => call('edit', { path: 'code.ts', startLine: 99, endLine: 99, newText: 'x' }), /past end of file/);
  await assert.rejects(() => call('edit', { path: 'code.ts', oldText: 'TWO', startLine: 3, newText: 'x' }), /not both/);

  // CRLF preserved on line-range edit
  await writeFile(join(dir, 'win.ts'), 'a\r\nb\r\nc\r\n');
  await call('edit', { path: 'win.ts', startLine: 2, endLine: 2, newText: 'B1\nB2' });
  assert.equal(await readFile(join(dir, 'win.ts'), 'utf8'), 'a\r\nB1\r\nB2\r\nc\r\n');
});

test('WorkspaceTracker Delta Read deduplicates unchanged repeated reads per minion, honours force:true, and invalidates on edits', async t => {
  const dir = await fixture(t);
  const bigBody = Array.from({ length: 40 }, (_, i) => `row-${i + 1}: ${'x'.repeat(60)}`).join('\n') + '\n';
  await writeFile(join(dir, 'doc.txt'), bigBody, 'utf8');
  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const as = (minionId: string) => (name: string, args: Record<string, unknown>) =>
    tools.find(c => c.name === name)!.execute(args, { workspace: dir, signal: new AbortController().signal, minionId, runtime: {} as any, emit: () => {} });

  const first = await as('minion-a')('read', { path: 'doc.txt', startLine: 1, endLine: 40 }) as { content: string; unchanged?: boolean };
  assert.equal(first.unchanged, undefined);
  assert.ok(first.content.length > 2000);

  // Same minion re-reading same range or sub-range while unchanged gets compact dedup notice
  const dup = await as('minion-a')('read', { path: 'doc.txt', startLine: 10, endLine: 20 }) as { content: string; unchanged?: boolean };
  assert.equal(dup.unchanged, true);
  assert.ok(dup.content.length < 120, 'unchanged repeated read must save >95% chars');

  // Explicit force:true returns full text
  const forced = await as('minion-a')('read', { path: 'doc.txt', startLine: 10, endLine: 12, force: true }) as { content: string; unchanged?: boolean };
  assert.equal(forced.unchanged, undefined);
  assert.match(forced.content, /10\| row-10:/);

  // Different minion is isolated and receives full text
  const peerRead = await as('minion-b')('read', { path: 'doc.txt', startLine: 1, endLine: 5 }) as { content: string; unchanged?: boolean };
  assert.equal(peerRead.unchanged, undefined);
  assert.match(peerRead.content, /1\| row-1:/);

  // After file mutation, minion-a receives fresh full text (no stale dedup)
  await as('minion-b')('edit', { path: 'doc.txt', startLine: 1, endLine: 1, newText: 'UPDATED-ROW-1' });
  const afterEdit = await as('minion-a')('read', { path: 'doc.txt', startLine: 1, endLine: 5 }) as { content: string; unchanged?: boolean };
  assert.equal(afterEdit.unchanged, undefined);
  assert.match(afterEdit.content, /1\| UPDATED-ROW-1/);
});

test('shell strips ANSI/progress noise, uses fast Git tracking in Git repos, search runs concurrently, and buildWorkspaceOverview summarizes layout', async t => {
  const dir = await fixture(t);
  git(dir, 'init', '-b', 'opt-branch');
  await writeFile(join(dir, 'base.txt'), 'v0\n', 'utf8');
  git(dir, 'add', 'base.txt');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'init');

  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const as = (minionId: string) => (name: string, args: Record<string, unknown>) =>
    tools.find(c => c.name === name)!.execute(args, { workspace: dir, signal: new AbortController().signal, minionId, runtime: {} as any, emit: () => {} });

  // 1. ANSI escape & CR progress bar denoising
  assert.equal(cleanShellOutput('\x1b[32mPASS\x1b[0m\nLoad 10%\rLoad 50%\rLoad 100%\n'), 'PASS\nLoad 100%\n');
  const noisy = await as('m1')('shell', {
    command: `${JSON.stringify(process.execPath)} -e "for(let i=1;i<=100;i++) process.stdout.write('\\r\\x1b[33mProgress '+i+'%\\x1b[0m'); process.stdout.write('\\n\\x1b[32mALL DONE\\x1b[0m\\n');"`,
  }) as { stdout: string; exitCode: number };
  assert.equal(noisy.exitCode, 0);
  assert.doesNotMatch(noisy.stdout, /\x1b\[/);
  assert.doesNotMatch(noisy.stdout, /Progress 1%/);
  assert.match(noisy.stdout, /Progress 100%\nALL DONE/);

  // 2. Fast Git-backed workspace.shell tracking catches create + modify + delete and enforces CAS
  await as('m-reader')('read', { path: 'base.txt' });
  await as('m-shell')('shell', {
    command: `${JSON.stringify(process.execPath)} -e "const fs=require('fs'); fs.writeFileSync('base.txt','v1-git-shell\\n'); fs.writeFileSync('created.txt','hello\\n');"`,
  });
  assert.deepEqual(tracker.touchedFiles('m-shell'), ['base.txt', 'created.txt']);
  await assert.rejects(
    () => as('m-reader')('write', { path: 'base.txt', content: 'stale\n' }),
    /Conflict: "base\.txt" was modified by m-shell/,
  );

  // 3. Concurrent workspace.search across many files
  await mkdir(join(dir, 'pkg'), { recursive: true });
  await Promise.all(Array.from({ length: 40 }, (_, i) =>
    writeFile(join(dir, 'pkg', `f${String(i).padStart(2, '0')}.ts`), i % 5 === 0 ? `export const HIT_${i} = true;\n` : 'export const miss = 0;\n', 'utf8'),
  ));
  const found = await as('m1')('search', { pattern: 'HIT_', glob: '*.ts' }) as { count: number; matches: string };
  assert.equal(found.count, 8);
  const first = await as('m1')('search', { pattern: 'HIT_', glob: '*.ts', maxMatches: 2 });
  assert.deepEqual(first, { matches: found.matches.split('\n').slice(0, 2).join('\n') + '\n', count: 2, truncated: true });
  assert.match(found.matches, /pkg\/f00\.ts:1:/);
  assert.match(found.matches, /pkg\/f35\.ts:1:/);

  // 4. Concise Zero-Turn buildWorkspaceOverview
  const overview = await buildWorkspaceOverview(dir);
  assert.ok(overview);
  assert.match(overview, /Workspace layout:.*base\.txt.*pkg\//);
  assert.match(overview, /Git branch: opt-branch/);
  assert.doesNotMatch(overview, /\.git/);
});

test('workspace tools tolerate strict-schema empty/zero placeholders and report clear directory read errors', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const call = (name: string, args: Record<string, unknown>) => tools.find(c => c.name === name)!.execute(args, ctx(dir));

  await call('write', { path: 'sample.txt', content: 'alpha\nbeta\ngamma\n' });
  await mkdir(join(dir, 'subdir'), { recursive: true });

  // 1. Strict-filled workspace.edit: oldText with placeholder startLine:1/endLine:0 and top-level blanks
  await call('edit', {
    path: 'sample.txt',
    oldText: '',
    newText: '',
    startLine: 1,
    endLine: 0,
    replaceAll: false,
    edits: [{ oldText: 'beta', newText: 'BETA', startLine: 1, endLine: 0, replaceAll: false }],
  });
  assert.equal(await readFile(join(dir, 'sample.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');

  // 2. Strict-filled line edit with empty oldText:"" and minimum placeholder startLine:1/endLine:1 alongside oldText
  await call('edit', {
    path: 'sample.txt',
    edits: [
      { oldText: '', newText: 'GAMMA', startLine: 3, endLine: 3, replaceAll: false },
      { oldText: 'alpha', newText: 'ALPHA', startLine: 1, endLine: 1, replaceAll: false },
    ],
  });
  assert.equal(await readFile(join(dir, 'sample.txt'), 'utf8'), 'ALPHA\nBETA\nGAMMA\n');

  // 3. Strict-filled empty edits:[] falls back to valid top-level edit, while empty edits:[] alone still rejects
  await call('edit', {
    path: 'sample.txt',
    edits: [],
    oldText: 'BETA',
    newText: 'beta2',
    startLine: 1,
    endLine: 0,
    replaceAll: false,
  });
  assert.equal(await readFile(join(dir, 'sample.txt'), 'utf8'), 'ALPHA\nbeta2\nGAMMA\n');
  await assert.rejects(() => call('edit', { path: 'sample.txt', edits: [] }), /edits must be a nonempty array/);
  // Genuine conflicting oldText + non-placeholder startLine still rejects
  await assert.rejects(() => call('edit', { path: 'sample.txt', oldText: 'GAMMA', startLine: 2, newText: 'x' }), /not both/);

  // 4. workspace.read endLine:0 reads to EOF; reading a directory gives clear guidance (not raw EISDIR)
  const full = await call('read', { path: 'sample.txt', startLine: 1, endLine: 0, force: false }) as { content: string; endLine: number };
  assert.equal(full.endLine, 3);
  assert.match(full.content, /3\| GAMMA/);
  await assert.rejects(() => call('read', { path: 'subdir' }), /Cannot read directory "subdir"/);

  // 5. workspace.search & workspace.list tolerate blank path/glob and zero maxMatches placeholders
  const searchRes = await call('search', { pattern: 'beta2', path: '', glob: '', maxMatches: 0, regex: false, caseSensitive: false }) as { count: number };
  assert.equal(searchRes.count, 1);
  const listRes = await call('ls', { path: '', recursive: false }) as { entries: string };
  assert.match(listRes.entries, /sample\.txt/);
});

test('attachment store parses image dimensions, stages attachments safely, deduplicates scoped attachment:// reads, and blocks .clawminions paths', async t => {
  const dir = await fixture(t);
  const store = createAttachmentStore(dir);
  const tools = createWorkspaceCapabilities({ attachments: store });
  const call = (name: string, args: Record<string, unknown>, minionId = 'reader-1') =>
    tools.find(c => c.name === name)!.execute(args, { workspace: dir, signal: new AbortController().signal, minionId, runtime: {} as any, emit: () => {} });

  // Valid PNG with IHDR 320x200
  const pngIhdr = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(pngIhdr, 0);
  pngIhdr.writeUInt32BE(13, 8);
  pngIhdr.write('IHDR', 12, 'ascii');
  pngIhdr.writeUInt32BE(320, 16);
  pngIhdr.writeUInt32BE(200, 20);
  pngIhdr[24] = 8; // bit depth
  pngIhdr[25] = 6; // RGBA

  // Valid GIF89a 64x48
  const gif = Buffer.alloc(14);
  gif.write('GIF89a', 0, 'ascii');
  gif.writeUInt16LE(64, 6);
  gif.writeUInt16LE(48, 8);

  // Valid JPEG with SOF0 800x600
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0x58, 0x03, 0x20, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]);

  // Valid WebP VP8L 128x96 (127 = 0x7f, 95 = 0x5f; packed: 127 | (95 << 14))
  const webpBits = (127 & 0x3fff) | ((95 & 0x3fff) << 14);
  const webp = Buffer.alloc(25);
  webp.write('RIFF', 0, 'ascii');
  webp.writeUInt32LE(17, 4);
  webp.write('WEBP', 8, 'ascii');
  webp.write('VP8L', 12, 'ascii');
  webp.writeUInt32LE(5, 16);
  webp[20] = 0x2f;
  webp.writeUInt32LE(webpBits >>> 0, 21);

  await writeFile(join(dir, 'chart.png'), pngIhdr);
  await writeFile(join(dir, 'icon.gif'), gif);
  await writeFile(join(dir, 'photo.jpg'), jpeg);
  await writeFile(join(dir, 'hero.webp'), webp);

  const chartRead = await call('read', { path: 'chart.png' }) as { content: string; contentParts: Array<{ type: string; ref?: AttachmentRef }> };
  assert.match(chartRead.content, /320x200/);
  assert.deepEqual({ w: chartRead.contentParts[1]?.ref?.width, h: chartRead.contentParts[1]?.ref?.height }, { w: 320, h: 200 });

  const gifRef = await store.inspect('icon.gif');
  assert.deepEqual({ w: gifRef?.width, h: gifRef?.height }, { w: 64, h: 48 });
  const jpegRef = await store.inspect('photo.jpg');
  assert.deepEqual({ w: jpegRef?.width, h: jpegRef?.height }, { w: 800, h: 600 });
  const webpRef = await store.inspect('hero.webp');
  assert.deepEqual({ w: webpRef?.width, h: webpRef?.height }, { w: 128, h: 96 });

  // A file replaced between inspection and hydration must not poison the old cache key.
  assert.ok(gifRef);
  await writeFile(join(dir, 'icon.gif'), pngIhdr);
  await assert.rejects(() => store.toDataUrl(gifRef), /Attachment changed/);
  await writeFile(join(dir, 'icon.gif'), gif);
  assert.equal(await store.toDataUrl(gifRef), 'data:image/gif;base64,' + gif.toString('base64'));

  // Staged attachment scoped read via attachment://<sha256>.png
  const staged = await store.stageBytes(pngIhdr, { name: 'clipboard.png', caption: 'UI bug' });
  assert.equal(staged.kind, 'staged');
  assert.match(staged.uri, /^attachment:\/\/[0-9a-f]{64}\.png$/);
  assert.equal(staged.width, 320);
  assert.equal(staged.height, 200);

  const stagedRead = await call('read', { path: staged.uri }) as { kind: string; content: string; contentParts: Array<{ type: string; ref?: AttachmentRef }> };
  assert.equal(stagedRead.kind, 'content');
  assert.equal(stagedRead.contentParts[1]?.type, 'image_ref');
  assert.equal(stagedRead.contentParts[1]?.ref?.uri, staged.uri);

  for (const [path, expected] of [['chart.png', chartRead], [staged.uri, stagedRead]] as const) {
    const result = await call('read', { path, startLine: 1, endLine: 1, force: false }, 'reader-2');
    assert.deepEqual(result, expected);
    assert.deepEqual(await call('read', { path, startLine: 2, endLine: 3, force: true }, 'reader-2'), expected);
  }

  // Duplicate read of attachment:// URI returns unchanged notice unless force:true
  const dupStaged = await call('read', { path: staged.uri }) as { unchanged?: boolean };
  assert.equal(dupStaged.unchanged, true);
  const forcedStaged = await call('read', { path: staged.uri, force: true }) as { kind: string };
  assert.equal(forcedStaged.kind, 'content');

  // Direct filesystem paths into .clawminions/ remain strictly blocked by RESERVED_DIRS
  const internalRel = `.clawminions/attachments/${staged.sha256.slice(0, 2)}/${staged.id}`;
  await assert.rejects(() => call('read', { path: internalRel }), /reserved|not allowed|\.clawminions/i);
  await assert.rejects(() => call('read', { path: 'attachment://../../etc/passwd' }), /Invalid attachment URI/);
});


