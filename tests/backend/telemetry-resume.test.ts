import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import files from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry, recoverLedgerSummary, scanPersistedEvents } from '../../src/adapters/telemetry/index.js';
import { exportRunArchive } from '../../src/runs/index.js';
import { analyzeRun } from '../../src/backend/index.js';
import { readEventsFromDisk } from '../../src/backend/sessions/index.js';

async function runDir(t: TestContext) {
  const dir = await files.mkdtemp(join(tmpdir(), 'claw-telemetry-resume-'));
  t.after(() => files.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('archive, ledger and hydration accept the same persisted records without normalizing the archive', async t => {
  const directory = await runDir(t);
  const path = join(directory, 'events.jsonl');
  const start = { type: 'runtime.start', seq: 41, data: { goal: '任务' } };
  const end = { type: 'runtime.complete' };
  const raw = [
    JSON.stringify(start), '  ', '{broken', 'null', '{"type":1}',
    '{"type":"model.delta","ephemeral":true,"seq":99}', JSON.stringify(end), '{"type":',
  ].join('\r\n');
  await files.writeFile(path, raw);
  await files.writeFile(join(directory, 'state.json'), '{}');
  const archive = await exportRunArchive({ workspace: directory, runId: 'run', directory });
  assert.deepEqual(archive.events, [start, end]);
  assert.equal((await recoverLedgerSummary(directory, 'run'))?.eventCount, 2);
  assert.deepEqual(await readEventsFromDisk(directory, 'run', 0), { events: [], lastSeq: 42 });
  assert.deepEqual(await readEventsFromDisk(directory, 'run', 1), {
    events: [{ ...end, runId: 'run', seq: 42 }], lastSeq: 42,
  });
  await assert.rejects(analyzeRun(directory), /Invalid JSON at .*events\.jsonl:3/);
  assert.equal(await files.readFile(path, 'utf8'), raw);
});

test('event scanning tolerates missing logs but propagates I/O and consumer errors', async t => {
  const directory = await runDir(t);
  const path = join(directory, 'events.jsonl');
  await scanPersistedEvents(directory, () => assert.fail('no events expected'));
  await files.writeFile(path, '{"type":"runtime.start"}\n');
  await assert.rejects(scanPersistedEvents(directory, () => { throw new SyntaxError('visitor failed'); }), /visitor failed/);
  await files.rm(path);
  await files.mkdir(path);
  await assert.rejects(scanPersistedEvents(directory, () => {}));
});

test('resuming a complete event without LF preserves its bytes and cursor, even across tail read blocks', async t => {
  const dir = await runDir(t);
  const path = join(dir, 'events.jsonl');
  const previous = '{"type":"runtime.start"}\r\n' + JSON.stringify({
    type: 'user.message', seq: 41, data: { content: '消息'.repeat(3000) },
  });
  await files.writeFile(path, previous);
  assert.equal((await readEventsFromDisk(dir, 'run', 1)).lastSeq, 41);
  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'run', syncEvents: true });
  telemetry.emit({ type: 'model.queued', ephemeral: true });
  assert.equal(await files.readFile(path, 'utf8'), previous, 'neither snapshots nor ephemeral events edit the log');
  telemetry.emit({ type: 'runtime.resume' });
  telemetry.emit({ type: 'runtime.complete' });
  const text = await files.readFile(path, 'utf8');
  assert.ok(text.startsWith(previous + '\n{'));
  const { events, lastSeq } = await readEventsFromDisk(dir, 'run', 3);
  assert.equal(lastSeq, 43);
  assert.deepEqual(events.map(e => [e.type, e.seq]), [['user.message', 41], ['runtime.resume', 42], ['runtime.complete', 43]]);
  assert.equal((await analyzeRun(dir)).status, 'completed');
});

test('a crash mid-UTF-8 record drops just that tail before buffered continuation and trace', async t => {
  const dir = await runDir(t);
  const path = join(dir, 'events.jsonl');
  const previous = '{"type":"runtime.start","seq":9,"data":{"goal":"任务"}}\r\n';
  const partial = Buffer.from('{"type":"model.message","data":{"content":"' + '中'.repeat(4000)).subarray(0, -1);
  const original = Buffer.concat([Buffer.from(previous), partial]);
  await files.writeFile(path, original);
  assert.equal((await readEventsFromDisk(dir, 'run', 1)).lastSeq, 9);
  assert.deepEqual(await files.readFile(path), original);
  const telemetry = new FileTelemetry(dir);
  telemetry.emit({ type: 'runtime.resume' });
  telemetry.emit({ type: 'runtime.stop' });
  await telemetry.finish();
  const text = await files.readFile(path, 'utf8');
  assert.ok(text.startsWith(previous));
  assert.deepEqual(text.trimEnd().split('\n').map(line => JSON.parse(line).type), ['runtime.start', 'runtime.resume', 'runtime.stop']);
  const { events, lastSeq } = await readEventsFromDisk(dir, 'run', 2);
  assert.equal(lastSeq, 11);
  assert.deepEqual(events.map(e => [e.type, e.seq]), [['runtime.resume', 10], ['runtime.stop', 11]]);
  assert.equal((await analyzeRun(dir)).status, 'stopped');
});

test('resuming never rewrites newline-terminated history, including earlier bad lines', async t => {
  const dir = await runDir(t);
  const path = join(dir, 'events.jsonl');
  const previous = '{malformed\n{"type":"runtime.start"}\n';
  await files.writeFile(path, previous);
  new FileTelemetry(dir).emit({ type: 'runtime.resume' });
  assert.ok((await files.readFile(path, 'utf8')).startsWith(previous + '{'));
  assert.equal((await readEventsFromDisk(dir, 'run')).lastSeq, 2);
});

test('telemetry observers get immediate detached copies, including live-only events and queued snapshots', async t => {
  const dir = await runDir(t);
  const seen: string[] = [];
  const telemetry = new FileTelemetry(dir, {}, event => {
    seen.push(event.type);
    event.data!.text = 'changed';
  }, {
    runId: 'run',
    onPersistState(state) {
      seen.push(String(state.status));
      state.status = 'changed';
      (state.usage as { totalTokens: number }).totalTokens = 1000;
    },
  });
  const data = { text: 'original' };
  telemetry.emit({ type: 'model.delta', ephemeral: true, data });
  assert.equal(data.text, 'original');
  telemetry.emit({ type: 'model.message', data });
  assert.equal(data.text, 'original');
  const usage = { totalTokens: 12 };
  telemetry.persistState({ status: 'running', usage });
  assert.equal(usage.totalTokens, 12);
  const saving = telemetry.persistStateAsync({ status: 'completed', usage });
  assert.deepEqual(seen, ['model.delta', 'model.message', 'running', 'completed']);
  assert.equal(usage.totalTokens, 12);
  await saving;
  const state = JSON.parse(await files.readFile(join(dir, 'state.json'), 'utf8'));
  const meta = JSON.parse(await files.readFile(join(dir, 'meta.json'), 'utf8'));
  assert.deepEqual(state, { runId: 'run', status: 'completed', usage });
  assert.equal(meta.status, 'completed');
  assert.equal(meta.totalTokens, 12);
});

test('cold resume retains the original run creation timestamp across sync and async snapshots', async t => {
  const dir = await runDir(t);
  const path = join(dir, 'meta.json');
  const createdAt = '2020-01-02T03:04:05.000Z';
  await files.writeFile(path, JSON.stringify({ runId: 'run', createdAt, updatedAt: createdAt }));
  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'run' });
  telemetry.persistState({ status: 'running' });
  assert.equal(JSON.parse(await files.readFile(path, 'utf8')).createdAt, createdAt);
  await telemetry.persistStateAsync({ status: 'completed' });
  const meta = JSON.parse(await files.readFile(path, 'utf8'));
  assert.equal(meta.createdAt, createdAt);
  assert.notEqual(meta.updatedAt, createdAt);
  assert.equal(meta.status, 'completed');
});

test('failed state, meta and summary renames preserve each published file and clean sibling temps', async t => {
  const dir = await runDir(t);
  const original = new FileTelemetry(dir);
  original.persistState({ status: 'waiting' });
  await original.finish();
  const rename = files.rename;
  const locked = Object.assign(new Error('temporary lock'), { code: 'EBUSY' });
  let target: string;
  let attempts = 0;
  const fail = () => { attempts++; throw locked; };
  t.mock.method(fs, 'renameSync', fail);
  t.mock.method(files, 'rename', async (from: string, to: string) => to === target ? fail() : rename(from, to));
  syncBuiltinESMExports();
  try {
    for (const file of ['state.json', 'meta.json', 'summary.json']) {
      target = join(dir, file);
      const previous = await files.readFile(target, 'utf8');
      const telemetry = new FileTelemetry(dir);
      attempts = 0;
      if (file === 'state.json') assert.throws(() => telemetry.persistState({ status: 'running' }), locked);
      else if (file === 'meta.json') await assert.rejects(telemetry.persistStateAsync({ status: 'running' }), locked);
      else await assert.rejects(telemetry.finish(), locked);
      assert.equal(attempts, process.platform === 'win32' ? 4 : 1);
      assert.equal(await files.readFile(target, 'utf8'), previous);
      assert.deepEqual((await files.readdir(dir)).filter(name => name.endsWith('.tmp')), []);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('failed temporary writes leave no partial snapshot files behind', async t => {
  const dir = await runDir(t);
  const write = fs.writeFileSync;
  const partialWrite = (path: string) => {
    write(path, '{"partial":');
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  };
  t.mock.method(fs, 'writeFileSync', partialWrite);
  t.mock.method(files, 'writeFile', async (path: string) => partialWrite(path));
  syncBuiltinESMExports();
  try {
    const telemetry = new FileTelemetry(dir);
    assert.throws(() => telemetry.persistState({}), /disk full/);
    await assert.rejects(telemetry.persistStateAsync({}), /disk full/);
    assert.deepEqual(await files.readdir(dir), []);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
