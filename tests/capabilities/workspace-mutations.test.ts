import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { computeFileDigest, createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';

async function fixture(t: TestContext) {
  const workspace = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'claw-mutations-')));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const tracker = new WorkspaceTracker();
  const tools = createWorkspaceCapabilities({ tracker });
  const call = (name: string, args = {}, signal = new AbortController().signal) => tools.find(c => c.name === name)!.execute(
    { path: 'file', ...args }, { minionId: 'writer', workspace, signal, runtime: {} as never, emit: () => {} },
  );
  return { workspace, file: join(workspace, 'file'), tracker, call };
}

test('sharing violations retry rename only; expiry and abort preserve the original and remove temp files', async t => {
  const { workspace, file, call } = await fixture(t);
  await fs.writeFile(file, 'original');
  const rename = fs.rename;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let attempts = 0;
  let failures = Infinity;
  const abort = new AbortController();
  const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === file || to.toLowerCase() === file.toLowerCase()) {
      attempts++;
      if (failures < 0) abort.abort();
      if (attempts <= failures || failures < 0) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    }
    return rename(from, to);
  });
  try {
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await assert.rejects(call('write', { content: 'lost' }), /locked/);
    assert.equal(attempts, 5);
    failures = -1;
    await assert.rejects(call('write', { content: 'cancelled' }, abort.signal), /aborted/i);
    assert.equal(await fs.readFile(file, 'utf8'), 'original');
    assert.deepEqual(await fs.readdir(workspace), ['file']);
    attempts = 0;
    failures = 1;
    await call('write', { content: 'committed' });
    assert.equal(attempts, 2);
    assert.equal(await fs.readFile(file, 'utf8'), 'committed');
  } finally {
    Object.defineProperty(process, 'platform', platform);
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('edit validates exact bytes before replacement and preserves the BOM on first-line edits', async t => {
  const { file, call, tracker } = await fixture(t);
  const invalid = Buffer.from([0x61, 0x0a, 0xc2, 0x20]);
  await fs.writeFile(file, invalid);
  await assert.rejects(call('edit', { oldText: 'a', newText: 'b' }), /invalid UTF-8/i);
  assert.deepEqual(await fs.readFile(file), invalid);
  assert.deepEqual(tracker.touchedFiles('writer'), []);
  await fs.writeFile(file, '\uFEFFfirst\n�\n');
  await call('edit', { startLine: 1, newText: 'edited' });
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFFedited\n�\n');
  await call('edit', { startLine: 1, endLine: 0, newText: 'inserted' });
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFFinserted\nedited\n�\n');
});

test('only ENOENT is a missing fingerprint; a missing read refreshes CAS for file recreation', async t => {
  const { call, file, workspace } = await fixture(t);
  await assert.rejects(computeFileDigest(workspace), /directory/);
  await assert.rejects(computeFileDigest(file, AbortSignal.abort()), /aborted/i);
  assert.equal(await computeFileDigest(file), null);
  await fs.writeFile(file, 'initial');
  await call('read');
  await fs.rm(file);
  await assert.rejects(call('write', { content: 'too early' }), /Conflict/);
  await assert.rejects(call('read'), /Not found/);
  await call('write', { content: 'recreated' });
  await fs.rm(file);
  await assert.rejects(call('read'), /Not found/);
  await fs.writeFile(file, 'external');
  await assert.rejects(call('write', { content: 'too late' }), /Conflict/);
  assert.equal(await fs.readFile(file, 'utf8'), 'external');
});

test('a shell-attributed image write is not an image read', async t => {
  const { call, file, tracker } = await fixture(t);
  await fs.writeFile(file, Buffer.from('89504e470d0a1a0a0000000049454e44', 'hex'));
  const resolved = await fs.realpath(file);
  tracker.recordWrite(resolved, 'file', 'writer', await computeFileDigest(file));
  assert.equal((await call('read') as { kind: string }).kind, 'content');
  assert.equal((await call('read') as { unchanged: boolean }).unchanged, true);
});
