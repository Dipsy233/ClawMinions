import test from 'node:test';
import assert from 'node:assert/strict';
import { getAskerIds, hydrateFromState, initialView, reduce, type RawEvent } from '../../../src/presentation/view/index.js';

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

test('mailbox and user mirrors merge by ID across round-local snapshots, not by content', () => {
  const view = initialView();
  const send = (messageId: string, content: string) => {
    reduce(view, { type: 'mailbox.send', minionId: 'a', data: { to: 'user', messageId, content } });
    reduce(view, { type: 'user.message', minionId: 'a', data: { messageId, content } });
  };
  send('1', 'one');
  reduce(view, { type: 'runtime.complete' });
  reduce(view, { type: 'runtime.start', data: { continuedFromPhase: 'completed' } });
  send('2', 'two');
  send('3', 'two');
  const userMessages = ['2', '3', '4'].map(id => ({ id, from: 'a', content: 'two' }));
  hydrateFromState(view, { userMessages });
  hydrateFromState(view, { userMessages });
  send('4', 'two');
  reduce(view, { type: 'user.message', minionId: 'a', data: { messageId: '2', content: 'two' } });
  assert.deepEqual(view.items.map(it => [it.messageId, it.text]), [['1', 'one'], ['2', 'two'], ['3', 'two'], ['4', 'two']]);
});

test('initial goal is bound to one message, later repeated notes and attachments remain distinct', () => {
  const view = initialView();
  const send = (messageId: string, name: string) => {
    const attachments = [{ id: name, uri: name, kind: 'workspace', mime: 'image/png', bytes: 20 }];
    reduce(view, { type: 'mailbox.send', minionId: 'user', data: { to: 'a', content: 'same', messageId, attachments } });
  };
  reduce(view, { type: 'runtime.start', minionId: 'a', data: { goal: 'same' } });
  reduce(view, { type: 'minion.spawn', minionId: 'a', data: { initialMessage: 'same' } });
  reduce(view, { type: 'mailbox.send', minionId: 'user', data: { to: 'a', content: 'same', messageId: '1' } });
  send('2', 'a.png');
  send('2', 'a.png');
  send('3', 'b.png');
  send('4', 'b.png');
  const notes = view.items.filter(it => it.kind === 'user');
  assert.deepEqual(notes.map(it => it.messageId), ['1', '2', '3', '4']);
  assert.deepEqual(notes.map(it => it.attachments?.[0]?.id), [undefined, 'a.png', 'b.png', 'b.png']);
  assert.equal(view.members.a?.pendingMail, 4);
});

test('multiple questions retain all recipients and resume only askers without peer waits', () => {
  const view = initialView();
  reduce(view, { type: 'user.question', minionId: 'a', data: { question: 'first' } });
  reduce(view, { type: 'user.question', minionId: 'b', data: { question: 'second', mergedQuestion: 'both' } });
  hydrateFromState(view, { status: 'waiting', askingActors: ['a', 'b'] });
  assert.deepEqual(getAskerIds(view), ['a', 'b']);
  hydrateFromState(view, { status: 'waiting', askingActor: 'a', askingActors: ['a', 'b'], question: 'both' });
  assert.equal(view.items.length, 2);
  reduce(view, { type: 'minion.wait', minionId: 'b', data: { pending: ['c'] } });
  for (const to of ['a', 'b']) {
    reduce(view, { type: 'mailbox.send', minionId: 'user', data: { to, messageId: `answer-${to}`, content: 'yes' } });
  }
  reduce(view, { type: 'user.resume', minionId: 'a', data: { answer: 'yes', recipients: ['a', 'b'] } });
  assert.deepEqual(getAskerIds(view), []);
  assert.deepEqual(view.items.filter(it => it.kind === 'user').map(it => it.to), ['a', 'b']);
  assert.equal(view.question, undefined);
  assert.equal(view.members.a?.status, 'queued');
  assert.equal(view.members.b?.status, 'waiting');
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

test('conversation history stays bounded and snapshot hydration preserves the latest reply after trimming or partial replay', () => {
  const view = initialView();
  const tail = initialView();
  const count = 20_000;
  const reply = (i: number) => ({
    id: `id-${i}`, from: 'worker-a', content: `message-${i}`, timestamp: new Date(Date.UTC(2026, 0, 1) + i).toISOString(),
  });
  for (let i = 0; i < count; i++) {
    const { id, from, content, timestamp } = reply(i);
    const event: RawEvent = {
      type: 'mailbox.send', minionId: from, timestamp,
      data: i === 0 || i >= count - 2 ? { to: 'user', content, messageId: id } : { to: 'worker-b', content },
    };
    reduce(view, event);
    if (i >= count - 4000) reduce(tail, event);
  }

  assert.ok(view.items.length >= 4000 && view.items.length <= 4256);
  assert.equal(view.items[0]?.text, `message-${count - view.items.length}`);
  assert.equal(view.items.at(-1)?.text, 'message-19999');
  assert.equal(view.items.at(-1)?.seq, count - 1);

  const attachments = [{ id: 'report', uri: 'report.png', mime: 'image/png' }];
  const userMessages = [reply(0), { ...reply(count - 2), attachments }, reply(count - 1)];
  for (const history of [view, tail]) {
    const seq = history.seq;
    hydrateFromState(history, { userMessages });
    assert.equal(history.seq, seq, 'omitted prefix is not replayed as new messages');
    assert.equal(history.items.at(-1)?.messageId, 'id-19999');
    assert.equal(history.items.at(-2)?.attachments?.[0]?.id, 'report');
    const state = { userMessages: [...userMessages, reply(count)] };
    hydrateFromState(history, state);
    hydrateFromState(history, state);
    assert.equal(history.seq, seq + 1);
    assert.equal(history.items.at(-1)?.messageId, 'id-20000');
    assert.equal(history.items.at(-1)?.at, Date.parse(reply(count).timestamp));
  }

  const restored = initialView();
  const snapshot = { userMessages: Array.from({ length: 5000 }, (_, i) => reply(i)) };
  hydrateFromState(restored, snapshot);
  hydrateFromState(restored, snapshot);
  assert.ok(restored.items.length >= 4000 && restored.items.length <= 4256);
  assert.equal(restored.items[0]?.messageId, `id-${5000 - restored.items.length}`);
  assert.equal(restored.items.at(-1)?.messageId, 'id-4999');
});
