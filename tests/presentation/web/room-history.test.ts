import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialView, reduce, type RawEvent } from '../../../src/presentation/view/index.js';
import { buildRoomFeed } from '../../../src/presentation/web/lib/chatModel.js';

const peerMessage: RawEvent = {
  type: 'mailbox.send',
  seq: 7,
  runId: 'run-1',
  timestamp: '2026-01-01T00:00:00.000Z',
  minionId: 'worker-a',
  data: { from: 'worker-a', to: 'worker-b', content: 'review completed' },
};

function restoredView(events: RawEvent[]) {
  const view = initialView();
  for (const event of events) reduce(view, event);
  return view;
}

test('peer mailbox history remains visible in selected team/member rooms after snapshot restore', () => {
  // Desktop snapshots and LAN run snapshots both replay durable events into the same shared view.
  const view = restoredView([peerMessage]);
  let selectedRoom = 'team';

  const teamFeed = buildRoomFeed(view, selectedRoom);
  assert.equal(teamFeed.length, 1);
  assert.equal(teamFeed[0]?.kind, 'item');
  if (teamFeed[0]?.kind === 'item') assert.equal(teamFeed[0].item.text, 'review completed');

  selectedRoom = 'member:worker-a';
  const senderFeed = buildRoomFeed(view, selectedRoom);
  assert.equal(senderFeed.length, 1);
  if (senderFeed[0]?.kind === 'item') assert.equal(senderFeed[0].item.from, 'worker-a');

  selectedRoom = 'member:worker-b';
  const recipientFeed = buildRoomFeed(view, selectedRoom);
  assert.equal(recipientFeed.length, 1);
  if (recipientFeed[0]?.kind === 'item') assert.equal(recipientFeed[0].item.to, 'worker-b');
});

test('ordinary model prose is private to its sender room with traces enabled', () => {
  const text = '普通回复'.repeat(1500);
  const view = restoredView([{
    ...peerMessage, type: 'model.message',
    data: { requestId: 'worker-a:1', content: text },
  }]);
  for (const room of ['dm', 'team', 'member:worker-a']) {
    const feed = buildRoomFeed(view, room, { showTraces: false });
    assert.equal(feed.length, 0);
  }
  for (const room of ['dm', 'team', 'member:worker-b']) {
    assert.equal(buildRoomFeed(view, room, { showTraces: true }).length, 0);
  }
  const privateFeed = buildRoomFeed(view, 'member:worker-a', { showTraces: true });
  assert.equal(privateFeed.length, 1);
  assert.equal(privateFeed[0]?.kind, 'item');
  if (privateFeed[0]?.kind === 'item') {
    assert.equal(privateFeed[0].item.kind, 'private');
    assert.equal(privateFeed[0].item.text, text);
  }
  assert.ok(!('deliveryOutput' in view));
  assert.notEqual(view.status, 'completed');
});

test('peer mailbox history is intentionally excluded from DM but DM deliveries remain visible there', () => {
  const view = restoredView([
    peerMessage,
    { ...peerMessage, seq: 8, data: { from: 'worker-a', to: 'user', content: 'delivered to user' } },
  ]);
  const feed = buildRoomFeed(view, 'dm');
  assert.equal(feed.length, 1);
  assert.equal(feed[0]?.kind, 'item');
  if (feed[0]?.kind === 'item') assert.equal(feed[0].item.text, 'delivered to user');
});
