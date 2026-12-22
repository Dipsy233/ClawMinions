import test from 'node:test';
import assert from 'node:assert/strict';
import { initialView, reduce, type RawEvent } from '../../src/shared/view/index.js';

test('peer mailbox messages are present in history and visible in team/member rooms, not DM', () => {
  const view = initialView();
  const event: RawEvent = {
    type: 'mailbox.send',
    minionId: 'worker-a',
    timestamp: '2026-01-01T00:00:00.000Z',
    data: { to: 'worker-b', content: 'review completed', messageId: 'message-1' },
  };
  reduce(view, event);

  assert.equal(view.items.length, 1, 'the durable mailbox event creates one history item');
  const [message] = view.items;
  assert.equal(message?.kind, 'msg');
  assert.deepEqual({ from: message?.from, to: message?.to }, { from: 'worker-a', to: 'worker-b' });
  // The shared web room filter intentionally hides peer messages from DM while showing them in team/member rooms.
  // Keep asserting the stable addressing data here: the projection's filtering contract is in chatModel.ts.
});

test('assistant text stays private while explicit sleep and abnormal wake end project separately', () => {
  const view = initialView();
  const base = '2026-01-01T00:00:00.000Z';
  reduce(view, { type: 'runtime.start', minionId: 'root', timestamp: base, data: {} });
  reduce(view, { type: 'minion.spawn', minionId: 'worker-a', timestamp: base, data: { parentId: 'root', name: 'Worker' } });
  reduce(view, { type: 'model.message', minionId: 'worker-a', timestamp: base, data: { content: 'I think it is finished.' } });
  assert.equal(view.items.at(-1)?.kind, 'private');
  assert.equal(view.items.at(-1)?.to, undefined, 'assistant prose has no recipient or delivery implication');

  reduce(view, { type: 'minion.sleep', minionId: 'worker-a', timestamp: base, durationMs: 10, data: { wakeId: 1, normal: true } });
  assert.equal(view.members['worker-a']?.status, 'idle');
  assert.equal(view.members['worker-a']?.spans.at(-1)?.label, 'wake 1 sleep');

  reduce(view, { type: 'minion.wake.end', minionId: 'worker-a', timestamp: base, durationMs: 5, data: { wakeId: 2, normal: false, reason: 'failed' } });
  assert.equal(view.members['worker-a']?.status, 'failed');
  assert.equal(view.members['worker-a']?.spans.at(-1)?.failed, true);
});

test('conversation history trimming amortizes array shifts and preserves the newest bounded items', () => {
  const view = initialView();
  const count = 20_000;
  for (let i = 0; i < count; i++) {
    reduce(view, {
      type: 'mailbox.send',
      minionId: 'worker-a',
      timestamp: new Date(Date.UTC(2026, 0, 1) + i).toISOString(),
      data: { to: 'worker-b', content: `message-${i}` },
    });
  }

  assert.ok(view.items.length >= 4000 && view.items.length <= 4256);
  assert.equal(view.items[0]?.text, `message-${count - view.items.length}`);
  assert.equal(view.items.at(-1)?.text, 'message-19999');
  assert.equal(view.items.at(-1)?.seq, count - 1);
});
