import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry, type RunMetaFile } from '../../src/adapters/telemetry/index.js';
import { analyzeRun } from '../../src/backend/index.js';
import { formatAcceptanceGate } from '../../src/runners/llm-loop/prompt.js';

test('FileTelemetry writes compact state.json, atomic meta.json, and flushes buffered JSONL events cleanly', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-meta-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'run-meta-1' });
  const start = { type: 'runtime.start', runId: 'spoofed-run', minionId: 'minion-0', data: { goal: 'Ship feature X' } };
  telemetry.emit(start);
  telemetry.emit({ type: 'minion.wake', minionId: 'minion-0' });
  telemetry.emit({
    type: 'model.complete',
    minionId: 'minion-0',
    model: 'm',
    durationMs: 50,
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
  });
  telemetry.emit({ type: 'minion.sleep', minionId: 'minion-0' });

  await telemetry.persistStateAsync({
    runId: 'spoofed-run',
    status: 'completed',
    goal: 'Ship   feature\nX',
    minions: [{ id: 'minion-0' }, { id: 'minion-1' }],
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    output: 'Delivered cleanly.\nAll tests pass.',
  });
  await telemetry.flush();

  // state.json must be compact (no 2-space pretty indentation)
  const rawState = await readFile(join(dir, 'state.json'), 'utf8');
  assert.equal(rawState.trim().includes('\n'), false, 'state.json must be single-line compact JSON');
  const parsedState = JSON.parse(rawState);
  assert.equal(parsedState.runId, 'run-meta-1');
  assert.equal(parsedState.status, 'completed');

  // meta.json must exist with exact RunMetaFile contract
  const rawMeta = await readFile(join(dir, 'meta.json'), 'utf8');
  const meta = JSON.parse(rawMeta) as RunMetaFile;
  assert.equal(meta.runId, 'run-meta-1');
  assert.equal(meta.goal, 'Ship feature X');
  assert.equal(meta.status, 'completed');
  assert.equal(meta.totalTokens, 100);
  assert.equal(meta.minionCount, 2);
  assert.equal(meta.lastPreview, 'Delivered cleanly. All tests pass.');
  assert.ok(!Number.isNaN(Date.parse(meta.createdAt)));
  assert.ok(!Number.isNaN(Date.parse(meta.updatedAt)));

  // Buffered events must all be flushed in order
  const eventLines = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(
    eventLines.map(e => e.type),
    ['runtime.start', 'minion.wake', 'model.complete', 'minion.sleep'],
  );

  assert.ok(eventLines.every(event => event.runId === 'run-meta-1'));

  // Sync persistState also updates meta.json and keeps state.json compact
  telemetry.persistState({
    runId: 'spoofed-run',
    status: 'stopped',
    goal: 'Stopped goal',
    minions: [{ id: 'minion-0' }],
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
  });
  const updatedMeta = JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')) as RunMetaFile;
  assert.equal(updatedMeta.runId, 'run-meta-1');
  assert.equal(updatedMeta.status, 'stopped');
  assert.equal(updatedMeta.minionCount, 1);
  assert.equal(updatedMeta.lastPreview, undefined);
});

test('FileTelemetry tracks peakActiveMinions independently from peakInflightRequests while preserving maxConcurrent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-peaks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'run-peaks' });

  // 4 minions wake concurrently, but global FIFO queue caps in-flight LLM requests at 2
  telemetry.emit({ type: 'minion.wake', minionId: 'm0' });
  telemetry.emit({ type: 'minion.wake', minionId: 'm1' });
  telemetry.emit({ type: 'minion.wake', minionId: 'm2' });
  telemetry.emit({ type: 'minion.wake', minionId: 'm3' });

  // m0 and m1 start in-flight requests (peakInflight = 2); m2 starts then gets queued
  telemetry.emit({ type: 'model.start', minionId: 'm0', model: 'm', ephemeral: true, data: { requestId: 'r0' } });
  telemetry.emit({ type: 'model.start', minionId: 'm1', model: 'm', ephemeral: true, data: { requestId: 'r1' } });
  telemetry.emit({ type: 'model.queued', minionId: 'm2', model: 'm', ephemeral: true, data: { requestId: 'r2', position: 1, active: 2, limit: 2 } });

  // r0 finishes -> r2 acquires slot and starts (still peakInflight = 2)
  telemetry.emit({ type: 'model.complete', minionId: 'm0', model: 'm', durationMs: 25, data: { requestId: 'r0' } });
  telemetry.emit({ type: 'model.start', minionId: 'm2', model: 'm', ephemeral: true, data: { requestId: 'r2' } });
  telemetry.emit({ type: 'model.complete', minionId: 'm1', model: 'm', durationMs: 30, data: { requestId: 'r1' } });
  telemetry.emit({ type: 'model.complete', minionId: 'm2', model: 'm', durationMs: 35, data: { requestId: 'r2' } });

  telemetry.emit({ type: 'minion.sleep', minionId: 'm0' });
  telemetry.emit({ type: 'minion.sleep', minionId: 'm1' });
  telemetry.emit({ type: 'minion.sleep', minionId: 'm2' });
  telemetry.emit({ type: 'minion.sleep', minionId: 'm3' });

  const summary = await telemetry.finish();
  assert.equal(summary.peakActiveMinions, 4);
  assert.equal(summary.maxConcurrent, 4, 'maxConcurrent stays aligned with peakActiveMinions for backwards compatibility');
  assert.equal(summary.peakInflightRequests, 2, 'peakInflightRequests must reflect true in-flight model request concurrency');
  assert.equal(summary.modelRequests, 3);

  // finish() synchronously flushes events.jsonl without needing explicit await flush()
  const lines = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 11);
});

test('FileTelemetry remembers failed background appends at every write barrier and preserves the previous summary', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-append-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir);
  telemetry.emit({ type: 'runtime.start' });
  const previous = await telemetry.finish();
  const path = join(dir, 'events.jsonl');
  await rm(path);
  await mkdir(path);
  telemetry.emit({ type: 'runtime.complete' });
  await Promise.resolve(); // Let the scheduled microtask take the buffered lines first.
  await assert.rejects(telemetry.flush(), /EISDIR|EPERM|EACCES/);
  await rm(path, { recursive: true });
  telemetry.emit({ type: 'runtime.resume' });
  await assert.rejects(telemetry.persistStateAsync({ status: 'running' }), /EISDIR|EPERM|EACCES/);
  await assert.rejects(telemetry.finish(), /EISDIR|EPERM|EACCES/);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8')), previous);
});

test('FileTelemetry does not conceal a failed first append or queued state write at finish', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events = new FileTelemetry(dir);
  await mkdir(join(dir, 'events.jsonl'));
  assert.throws(() => events.emit({ type: 'runtime.start' }), /EISDIR|EPERM|EACCES/);
  await assert.rejects(events.finish(), /EISDIR|EPERM|EACCES/);
  const state = new FileTelemetry(dir);
  await mkdir(join(dir, 'state.json'));
  await assert.rejects(state.persistStateAsync({ status: 'stopped' }), /EISDIR|EPERM|EACCES/);
  await assert.rejects(state.flush(), /EISDIR|EPERM|EACCES/);
  await assert.rejects(state.finish(), /EISDIR|EPERM|EACCES/);
});

test('ledger and trace use the current lifecycle, not a previous completion or a member event', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-phase-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir);
  const check = async (type: string, status: string) => {
    telemetry.emit({ type });
    assert.equal((await telemetry.finish()).completed, status === 'completed', type);
    assert.equal((await analyzeRun(dir)).status, status, type);
  };
  await check('runtime.complete', 'completed');
  await check('runtime.start', 'running');
  await check('task.completed', 'running');
  await check('runtime.completed', 'running');
  await check('user.question', 'waiting');
  await check('user.resume', 'running');
  await check('runtime.complete', 'completed');
  await check('minion.wake.end', 'completed');
  await check('runtime.resume', 'running');
  await check('runtime.stop', 'stopped');
  await check('runtime.complete', 'completed');
  await check('runtime.persistence_error', 'stopped');
});

test('cold continuation preserves priorUsage exactly once across ledgers and metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-telemetry-prior-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const priorUsage = { inputTokens: 90, outputTokens: 10, totalTokens: 100 };
  const usage = { inputTokens: 9, outputTokens: 1, totalTokens: 10 };
  const first = new FileTelemetry(dir, {}, undefined, { priorUsage });
  first.emit({ type: 'model.complete', minionId: 'a', usage });
  first.emit({ type: 'runtime.complete' });
  const next = new FileTelemetry(dir, {}, undefined, { seedSummary: await first.finish() });
  assert.equal(next.summary().completed, false);
  next.emit({ type: 'runtime.start' });
  next.emit({ type: 'model.retry', minionId: 'a', usage });
  next.emit({ type: 'model.error', minionId: 'a', usage });
  next.emit({ type: 'runtime.stop' });
  await next.persistStateAsync({ status: 'stopped', usage });
  const summary = await next.finish();
  assert.equal(summary.usage.totalTokens, 20);
  assert.equal(summary.cumulativeUsage?.totalTokens, 120);
  assert.equal((await analyzeRun(dir)).totals.totalTokens, 20);
  assert.equal(JSON.parse(await readFile(join(dir, 'meta.json'), 'utf8')).totalTokens, 120);
});

test('formatAcceptanceGate describes final delivery without exposing deprecated org.complete tool name', () => {
  const formatted = formatAcceptanceGate({
    requiredFiles: ['dist/app.js'],
    command: 'npm test',
  });
  assert.ok(formatted);
  assert.match(formatted, /run and verify before finishing/);
  assert.doesNotMatch(formatted, /org\.complete/);
});
