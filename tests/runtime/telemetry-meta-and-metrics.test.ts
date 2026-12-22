import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry, type RunMetaFile } from '../../src/adapters/telemetry/index.js';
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

test('formatAcceptanceGate describes final delivery without exposing deprecated org.complete tool name', () => {
  const formatted = formatAcceptanceGate({
    requiredFiles: ['dist/app.js'],
    command: 'npm test',
  });
  assert.ok(formatted);
  assert.match(formatted, /run and verify before final delivery/);
  assert.doesNotMatch(formatted, /org\.complete/);
});
