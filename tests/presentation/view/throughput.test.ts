import test from 'node:test';
import assert from 'node:assert/strict';
import { getTeamThroughput, hydrateFromState, initialView, reduce, type RawEvent } from '../../../src/presentation/view/index.js';

const epoch = Date.parse('2026-01-01T00:00:00Z');
function run() {
  const view = initialView();
  const event = (ms: number, type: string, extra: Partial<RawEvent> = {}) =>
    reduce(view, { type, timestamp: new Date(epoch + ms).toISOString(), ...extra });
  const delta = (ms: number, id: string, tokens: number, kind = 'text') =>
    event(ms, 'model.delta', { minionId: id, data: { requestId: id, kind, delta: '甲'.repeat(tokens) } });
  const complete = (ms: number, id: string, output: number, durationMs: number, type = 'model.complete') =>
    event(ms, type, { minionId: id, durationMs, usage: { inputTokens: 100, outputTokens: output, totalTokens: 100 + output } });
  event(0, 'runtime.start');
  return { view, event, delta, complete, rate: (ms: number) => getTeamThroughput(view, epoch + ms) };
}

test('team TPS combines staggered agents over one wall-clock window and completion does not double count', () => {
  const r = run();
  r.event(0, 'minion.spawn', { minionId: 'a' });
  r.event(5000, 'minion.spawn', { minionId: 'b' });
  r.event(5000, 'model.start', { minionId: 'b', data: { requestId: 'b' } });
  // A generates 600 tokens over ten seconds, B starts halfway through and generates 200.
  for (let second = 1; second <= 10; second++) {
    r.delta(second * 1000, 'a', 60, 'thinking');
    if (second > 5) r.delta(second * 1000, 'b', 40, 'tool');
  }
  assert.equal(r.rate(10_000).realtimeTps, 80);
  r.complete(10_000, 'a', 600, 10_000);
  r.complete(10_000, 'b', 200, 5000);
  assert.equal(r.rate(10_000).realtimeTps, 80);
  assert.equal(r.rate(10_000).averageTps, 80);
  assert.equal(r.rate(15_000).realtimeTps, 50);
  assert.equal(r.rate(20_000).realtimeTps, 0, 'old samples expire even without new events');
});

test('team TPS merges out-of-order streams by millisecond and expires the inclusive cutoff', () => {
  const r = run();
  r.delta(3000, 'a', 30);
  r.delta(1000, 'b', 10);
  r.delta(2000, 'a', 20);
  r.delta(1000, 'a', 40);
  assert.equal(r.view.throughput.samples.length, 3);
  assert.equal(r.rate(10_000).realtimeTps, 10);
  r.delta(11_000, 'b', 50);
  r.delta(1000, 'b', 60); // Already outside the window; do not resurrect it.
  assert.equal(r.view.throughput.samples.length, 3);
  assert.equal(r.rate(11_000).realtimeTps, 10);
  r.delta(13_000, 'a', 70);
  assert.equal(r.view.throughput.samples.length, 2);
  assert.equal(r.rate(13_000).realtimeTps, 12);
});

test('team TPS uses startup duration and final usage never creates a completion spike', () => {
  const r = run();
  r.delta(1000, 'a', 40);
  assert.equal(r.rate(2000).realtimeTps, 20);
  r.delta(59_000, 'a', 100);
  r.complete(60_000, 'a', 3000, 60_000);
  assert.equal(r.rate(60_000).realtimeTps, 10);
  assert.equal(r.rate(60_000).averageTps, 50);
  const plain = run();
  plain.complete(60_000, 'a', 3000, 60_000);
  assert.equal(plain.rate(60_000).realtimeTps, undefined, 'no fabricated live rate for non-streamed/history responses');
  assert.equal(plain.rate(60_000).averageTps, 50);
});

test('average TPS excludes questions, stopped time and gaps between rounds, but includes tools, retries and reported error output', () => {
  const r = run();
  r.delta(1000, 'a', 100);
  r.complete(10_000, 'a', 100, 10_000);
  r.event(10_000, 'user.question', { minionId: 'a', data: { question: 'Continue?' } });
  assert.equal(r.rate(100_000).averageTps, 10);
  assert.equal(r.rate(100_000).realtimeTps, 0);
  r.event(100_000, 'user.resume', { data: { answer: 'yes' } });
  assert.equal(r.rate(101_000).realtimeTps, undefined, 'new segment does not reuse stale samples');
  r.event(101_000, 'tool.start', { minionId: 'a' });
  r.event(105_000, 'model.retry', { minionId: 'a' });
  r.complete(110_000, 'a', 100, 5000, 'model.error');
  r.event(110_000, 'runtime.stop');
  assert.equal(r.rate(200_000).averageTps, 10);
  r.event(200_000, 'runtime.start');
  r.complete(210_000, 'b', 100, 10_000);
  r.event(210_000, 'runtime.complete');
  assert.equal(r.rate(300_000).averageTps, 10);
  r.event(300_000, 'runtime.start');
  r.complete(310_000, 'b', 100, 10_000);
  r.event(310_000, 'runtime.complete');
  assert.equal(r.rate(900_000).averageTps, 10);
  assert.equal(r.rate(900_000).activeMs, 40_000);
  assert.equal(r.rate(900_000).realtimeTps, 0);
});

test('replayed unfinished runs exclude downtime at the next start and state hydration does not double count usage', () => {
  const r = run();
  r.complete(10_000, 'a', 100, 10_000);
  r.event(100_000, 'runtime.start');
  r.complete(110_000, 'a', 100, 10_000);
  r.event(110_000, 'runtime.complete');
  hydrateFromState(r.view, { status: 'completed', minions: [{ id: 'a' }], usageByMinion: { a: { inputTokens: 200, outputTokens: 200, totalTokens: 400 } } });
  assert.equal(r.rate(500_000).averageTps, 10);
  assert.equal(r.rate(500_000).activeMs, 20_000);
  assert.equal(getTeamThroughput(initialView()).averageTps, undefined);
});

test('streaming estimates are independent of chunk boundaries and rendering does not mutate window state', () => {
  const whole = run();
  const split = run();
  const text = '中文日本語한국abcd{}';
  whole.event(1000, 'model.delta', { minionId: 'a', data: { kind: 'text', delta: text } });
  for (const char of text) split.event(1000, 'model.delta', { minionId: 'a', data: { kind: 'text', delta: char } });
  assert.equal(whole.rate(2000).realtimeTps, split.rate(2000).realtimeTps);
  const before = structuredClone(whole.view.throughput);
  whole.rate(20_000);
  assert.deepEqual(whole.view.throughput, before);
  whole.delta(21_000, 'a', 10);
  assert.equal(whole.view.throughput.samples.length, 1, 'expired samples are pruned on ingestion');
});
