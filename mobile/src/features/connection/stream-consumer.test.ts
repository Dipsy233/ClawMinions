import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isModelDeltaFrame, StreamFlushScheduler } from './stream-consumer';

test('model deltas are distinct from tool events', () => {
  assert.equal(
    isModelDeltaFrame({
      type: 'event',
      event: { seq: 1, type: 'model.delta', data: { delta: 'hi' } },
    }),
    true,
  );
  assert.equal(
    isModelDeltaFrame({
      type: 'event',
      event: { seq: 2, type: 'tool.start', data: { name: 'read' } },
    }),
    false,
  );
});

test('stream flushes coalesce, accelerate for shorter delays and publish the latest readiness', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const scheduler = new StreamFlushScheduler(40);
  const flushes: boolean[] = [];
  const publish = (ready: boolean) => { flushes.push(ready); };
  scheduler.schedule(true, publish, 80);
  t.mock.timers.tick(25);
  scheduler.schedule(true, publish);
  scheduler.schedule(false, publish, 80);
  t.mock.timers.tick(39);
  assert.deepEqual(flushes, []);
  t.mock.timers.tick(1);
  assert.deepEqual(flushes, [false]);
  scheduler.schedule(true, publish);
  scheduler.clear();
  t.mock.timers.tick(80);
  assert.deepEqual(flushes, [false]);
});
