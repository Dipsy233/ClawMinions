import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { FileTelemetry, recoverLedgerSummary, type LedgerSummary } from '../../src/adapters/telemetry/index.js';
import type { RuntimeEvent, Usage } from '../../src/core/types/index.js';
import { openDebugSession } from '../../src/debug/index.js';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';

async function runDir(t: TestContext) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'claw-ledger-recovery-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const priorUsage: Usage = { inputTokens: 90, outputTokens: 10, totalTokens: 100, cachedInputTokens: 40 };
const usage: Usage = { inputTokens: 8, outputTokens: 2, totalTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 2, reasoningTokens: 1 };
const prices = { m: { inputCostPerMillion: 2, outputCostPerMillion: 4, cachedInputCostPerMillion: 1 } };

function bill(telemetry: FileTelemetry, type: 'model.complete' | 'model.error', timestamp: string) {
  telemetry.emit({
    type, minionId: 'a', model: 'm', usage, timestamp, durationMs: 7,
    data: { requestBytes: 11, promptCharacters: 13, toolDescriptionCharacters: 17 },
  });
}

for (const summaryState of ['stale', 'missing'] as const) {
  for (const phase of ['completed', 'crash'] as const) {
    test(`cold ledger recovery reconciles a ${summaryState} summary after ${phase}, preserving prior usage once`, async t => {
      const dir = await runDir(t);
      const summaryPath = join(dir, 'summary.json');
      const first = new FileTelemetry(dir, prices, undefined, { runId: 'run', priorUsage });
      first.emit({ type: 'runtime.start', timestamp: '2020-01-01T00:00:00.000Z' });
      first.emit({ type: 'minion.wake', minionId: 'a' });
      bill(first, 'model.complete', '2020-01-01T00:00:00.010Z');
      first.emit({ type: 'minion.sleep', minionId: 'a' });
      first.emit({ type: 'runtime.complete', timestamp: '2020-01-01T00:00:00.020Z' });
      const checkpoint = await first.finish();
      const originalSummary = await fs.readFile(summaryPath, 'utf8');
      if (summaryState === 'missing') await fs.rm(summaryPath);

      const continuation = new FileTelemetry(dir, prices, undefined, { runId: 'run', seedSummary: checkpoint });
      continuation.emit({ type: 'runtime.start', timestamp: '2020-01-01T00:00:01.000Z', data: { continuedFromPhase: 'completed' } });
      continuation.emit({ type: 'minion.wake', minionId: 'a' });
      continuation.emit({ type: 'model.retry', minionId: 'a', usage }); // Never a second usage charge.
      bill(continuation, 'model.error', '2020-01-01T00:00:01.010Z');
      continuation.emit({ type: 'tool.complete', minionId: 'a', durationMs: 3 });
      if (phase === 'completed') {
        continuation.emit({ type: 'minion.sleep', minionId: 'a' });
        continuation.emit({ type: 'runtime.complete', timestamp: '2020-01-01T00:00:01.020Z' });
      }
      await continuation.persistStateAsync({ status: phase === 'completed' ? 'completed' : 'running', usage });
      if (phase === 'completed') {
        const rename = fs.rename;
        const locked = Object.assign(new Error('summary replacement failed'), { code: 'EBUSY' });
        t.mock.method(fs, 'rename', async (from: string, to: string) => {
          if (to === summaryPath) throw locked;
          return rename(from, to);
        });
        syncBuiltinESMExports();
        try {
          await assert.rejects(continuation.finish(), locked);
        } finally {
          t.mock.restoreAll();
          syncBuiltinESMExports();
        }
      } // Crash case deliberately never calls finish().
      if (summaryState === 'stale') assert.equal(await fs.readFile(summaryPath, 'utf8'), originalSummary);
      else await assert.rejects(fs.readFile(summaryPath), { code: 'ENOENT' });
      const originalEvents = await fs.readFile(join(dir, 'events.jsonl'), 'utf8');
      const recovered = await recoverLedgerSummary(dir, 'run', prices);
      assert.ok(recovered);
      assert.equal(await fs.readFile(join(dir, 'events.jsonl'), 'utf8'), originalEvents, 'recovery must not rewrite the log');
      assert.equal(recovered.completed, phase === 'completed');
      assert.equal(recovered.usage.totalTokens, 20);
      assert.deepEqual(recovered.priorUsage, priorUsage);
      assert.equal(recovered.cumulativeUsage?.totalTokens, 120);
      assert.equal(recovered.cumulativeUsage?.cachedInputTokens, 48);
      assert.equal(recovered.usage.cacheWriteInputTokens, 4);
      assert.equal(recovered.usage.reasoningTokens, 2);
      assert.equal(recovered.byMinion.a?.totalTokens, 20);
      assert.equal(recovered.byModel.m?.totalTokens, 20);
      assert.equal(recovered.modelRequests, 2);
      assert.equal(recovered.failedModelRequests, 1);
      assert.equal(recovered.modelRetries, 1);
      assert.equal(recovered.requestBytes, 22);
      assert.equal(recovered.promptCharacters, 26);
      assert.equal(recovered.toolDescriptionCharacters, 34);
      assert.equal(recovered.modelMs, 14);
      assert.equal(recovered.toolCalls, 1);
      assert.equal(recovered.toolMs, 3);
      assert.equal(recovered.turns, 2);
      assert.equal(recovered.eventCount, originalEvents.trimEnd().split('\n').length);
      assert.deepEqual(await recoverLedgerSummary(dir, 'run', prices), recovered, 'read-only recovery is idempotent');

      const resumed = new FileTelemetry(dir, prices, undefined, { runId: 'run', seedSummary: recovered });
      assert.equal(resumed.summary().completed, false);
      resumed.emit({ type: 'runtime.resume' });
      bill(resumed, 'model.complete', '2020-01-01T00:00:02.000Z');
      resumed.emit({ type: 'runtime.complete' });
      await resumed.persistStateAsync({ status: 'completed', usage });
      const final = await resumed.finish();
      assert.equal(final.usage.totalTokens, 30);
      assert.deepEqual(final.priorUsage, priorUsage);
      assert.equal(final.cumulativeUsage?.totalTokens, 130);
      assert.equal(JSON.parse(await fs.readFile(join(dir, 'meta.json'), 'utf8')).totalTokens, 130);
      const recoveredAgain = await recoverLedgerSummary(dir, 'run', prices);
      assert.equal(recoveredAgain?.usage.totalTokens, 30, 'a fully checkpointed log must not be replayed on top of its summary');
      assert.equal(recoveredAgain?.cumulativeUsage?.totalTokens, 130);
      assert.equal(recoveredAgain?.modelRequests, 3);
      assert.equal(recoveredAgain?.eventCount, final.eventCount);
    });
  }
}

test('a legacy summary is rebuilt from all valid events, not just the 4000-event UI tail', async t => {
  const dir = await runDir(t);
  const telemetry = new FileTelemetry(dir, prices, undefined, { runId: 'run', priorUsage });
  telemetry.emit({ type: 'runtime.start' });
  bill(telemetry, 'model.complete', '2020-01-01T00:00:00.000Z');
  const legacy = await telemetry.finish();
  delete legacy.eventCount;
  legacy.peakInflightRequests = 3; // model.start may have been ephemeral and is not reconstructible.
  await fs.writeFile(join(dir, 'summary.json'), JSON.stringify(legacy));
  const path = join(dir, 'events.jsonl');
  await fs.appendFile(path, '{broken history}\n' + '{"type":"tool.skipped"}\n'.repeat(4100));
  // Ignore an accidentally persisted ephemeral event, but keep a complete final event without LF.
  await fs.appendFile(path, JSON.stringify({ type: 'model.complete', ephemeral: true, usage }) + '\n');
  await fs.appendFile(path, JSON.stringify({ type: 'model.error', minionId: 'b', model: 'm', usage }));
  const before = await fs.readFile(path);
  const recovered = await recoverLedgerSummary(dir, 'run', prices);
  assert.equal(recovered?.usage.totalTokens, 20);
  assert.equal(recovered?.cumulativeUsage?.totalTokens, 120);
  assert.equal(recovered?.byMinion.a?.totalTokens, 10);
  assert.equal(recovered?.byMinion.b?.totalTokens, 10);
  assert.equal(recovered?.toolsSkipped, 4100);
  assert.equal(recovered?.eventCount, 4103);
  assert.equal(recovered?.peakInflightRequests, 3);
  assert.deepEqual(await fs.readFile(path), before);
});

test('checkpoint recovery preserves historical prices and replays only the uncheckpointed cost', async t => {
  const dir = await runDir(t);
  const first = new FileTelemetry(dir, prices, undefined, { runId: 'run' });
  bill(first, 'model.complete', '2020-01-01T00:00:00.000Z');
  const seed = await first.finish();
  const newPrices = { m: { inputCostPerMillion: 20, outputCostPerMillion: 40, cachedInputCostPerMillion: 10 } };
  const tail = new FileTelemetry(dir, newPrices, undefined, { runId: 'run', seedSummary: seed });
  bill(tail, 'model.complete', '2020-01-01T00:00:01.000Z');
  await tail.flush();
  const expected = tail.summary();
  const recovered = await recoverLedgerSummary(dir, 'run', newPrices);
  assert.equal(recovered?.usage.totalTokens, 20);
  assert.equal(recovered?.estimatedCost, expected.estimatedCost);
  assert.equal(recovered?.savedCacheCost, expected.savedCacheCost);
});

test('a missing or damaged summary with an incomplete event tail recovers only durable requests', async t => {
  const dir = await runDir(t);
  await fs.writeFile(join(dir, 'summary.json'), '{"usage":');
  const events: RuntimeEvent[] = [
    { type: 'runtime.start' },
    { type: 'model.complete', usage, minionId: 'a', model: 'm' },
  ];
  await fs.writeFile(join(dir, 'events.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n{"type":"model.error","usage":');
  const recovered = await recoverLedgerSummary(dir, 'run', prices);
  assert.equal(recovered?.usage.totalTokens, 10);
  assert.equal(recovered?.modelRequests, 1);
  assert.equal(recovered?.eventCount, 2);
  assert.equal(recovered?.completed, false);
  assert.equal(recovered?.priorUsage, undefined);
});

for (const summaryState of ['stale', 'missing'] as const) {
  for (const phase of ['completed', 'crash'] as const) {
    test(`backend cold ${phase} resume repairs a ${summaryState} summary and keeps phase budget separate`, async t => {
      const { requests, ...options } = await chatEndpoint(t, (res, n) => {
        reply(res, tool(`send-${n}`, 'send', { to: 'user', content: `result ${n}` }), tool(`sleep-${n}`, 'sleep'));
      });
      const session = await openDebugSession(options);
      let first;
      let checkpoint: string;
      let second;
      try {
        first = await session.run('First phase');
        checkpoint = await fs.readFile(join(first.runDir, 'summary.json'), 'utf8');
        second = await session.resume(first.runId, 'Second phase');
      } finally {
        await session.close();
      }
      assert.equal(second.status, 'completed');
      const summaryPath = join(first.runDir, 'summary.json');
      if (summaryState === 'stale') await fs.writeFile(summaryPath, checkpoint);
      else await fs.rm(summaryPath);
      const eventsPath = join(first.runDir, 'events.jsonl');
      let before = await fs.readFile(eventsPath, 'utf8');
      if (phase === 'crash') {
        // Persisted model/tool outcomes, but no terminal lifecycle record or summary publication.
        const events = before.trimEnd().split('\n');
        const last = JSON.parse(events.at(-1)!) as RuntimeEvent;
        assert.equal(last.type, 'runtime.complete');
        before = events.slice(0, -1).join('\n') + '\n';
        await fs.writeFile(eventsPath, before);
        const statePath = join(first.runDir, 'state.json');
        const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
        state.status = 'running';
        delete state.output;
        await fs.writeFile(statePath, JSON.stringify(state));
      }
      const next = await openDebugSession(options);
      const resumed = await next.resume(first.runId, 'Third phase').finally(() => next.close());
      assert.equal(resumed.status, 'completed');
      assert.equal(resumed.runId, first.runId);
      assert.equal(requests.length, 3);
      const summary = JSON.parse(await fs.readFile(summaryPath, 'utf8')) as LedgerSummary;
      assert.equal(summary.usage.totalTokens, 39);
      assert.equal(summary.priorUsage, undefined, 'same-directory event usage is not external prior usage');
      assert.equal(summary.cumulativeUsage, undefined);
      assert.equal(summary.modelRequests, 3);
      const state = JSON.parse(await fs.readFile(join(first.runDir, 'state.json'), 'utf8'));
      assert.equal(state.usage.totalTokens, phase === 'completed' ? 13 : 26, 'Runtime retains its existing per-phase budget semantics');
      assert.equal(JSON.parse(await fs.readFile(join(first.runDir, 'meta.json'), 'utf8')).totalTokens, 39);
      const after = await fs.readFile(eventsPath, 'utf8');
      assert.ok(after.startsWith(before), 'cold recovery must append rather than rewrite history');
      const events = after.trimEnd().split('\n').map(line => JSON.parse(line) as RuntimeEvent);
      const eventTokens = events.reduce((total, event) => total + ((event.type === 'model.complete' || event.type === 'model.error') ? event.usage?.totalTokens ?? 0 : 0), 0);
      assert.equal(summary.usage.totalTokens, eventTokens);
      assert.equal(summary.eventCount, events.length);
    });
  }
}
