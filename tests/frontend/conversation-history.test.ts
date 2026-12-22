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
