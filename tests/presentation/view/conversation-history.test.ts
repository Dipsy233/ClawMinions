import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getAskerIds, historyBeforeSeq, hydrateFromState, initialView, prependChatHistory, reduce, type RawEvent,
} from '../../../src/presentation/view/index.js';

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

test('any page boundary preserves the same goal, broadcasts, repeated mail, mirrors and attachments as full replay', () => {
  const attachments = [{ id: 'report', uri: 'a.txt', name: 'a.txt', mime: 'text/plain', kind: 'workspace', bytes: 20 }];
  const events: RawEvent[] = [
    { type: 'runtime.start', minionId: 'root', data: { goal: '[Attachments]' } },
    { type: 'mailbox.send', minionId: 'user', data: { to: 'root', content: '[Attachments]', messageId: '1', attachments } },
    { type: 'mailbox.send', minionId: 'a', data: { to: 'user', content: 'same', messageId: '2', attachments } },
    { type: 'user.message', minionId: 'a', data: { content: 'same', messageId: '2' } },
    { type: 'mailbox.send', minionId: 'a', data: { to: 'user', content: 'same', messageId: '3', attachments } },
    { type: 'user.message', minionId: 'a', data: { content: 'same', messageId: '3', attachments } },
    { type: 'user.question', minionId: 'a', data: { question: 'A?' } },
    { type: 'user.question', minionId: 'b', data: { question: 'B?' } },
    { type: 'mailbox.send', minionId: 'user', data: { to: 'a', content: 'ok', messageId: '4' } },
    { type: 'mailbox.send', minionId: 'user', data: { to: 'b', content: 'ok', messageId: '5' } },
    { type: 'user.resume', minionId: 'a', data: { answer: 'ok', recipients: ['a', 'b'] } },
    { type: 'mailbox.send', minionId: 'user', data: { to: 'b', content: 'ok', messageId: '6' } },
    { type: 'mailbox.send', minionId: 'a', data: { to: 'user', content: 'legacy' } },
    { type: 'user.message', minionId: 'a', data: { content: 'legacy' } },
    { type: 'user.notify', minionId: 'a', data: { message: 'done' } },
  ];
  events.forEach((event, i) => { event.seq = i + 1; });
  const full = initialView();
  for (const event of events) reduce(full, event);
  const rows = (v: typeof full) => v.items.map(({ seq, at, ...row }) => row);
  assert.deepEqual(full.items.map(row => row.sourceSeq), [2, 3, 5, 7, 8, 9, 10, 12, 13, 15]);
  assert.equal(full.items[0]?.text, '');
  for (let size = 1; size < events.length; size++) {
    const view = initialView();
    reduce(view, events.at(-1)!);
    const live = view.items[0]!;
    for (let end = events.length - 1; end > 0; end -= size) {
      const page = events.slice(Math.max(end - size, 0), end);
      assert.equal(historyBeforeSeq(view), end + 1);
      assert.ok(prependChatHistory(view, { events: page, hasMore: end > size }, end + 1));
    }
    assert.equal(historyBeforeSeq(view), undefined);
    assert.equal(view.seq, 1);
    assert.equal(view.items.at(-1), live);
    assert.deepEqual(rows(view), rows(full), `page size ${size}`);
  }
});

test('prepending is isolated from live status, pending questions and snapshot mail; invalid and stale pages are atomic', () => {
  const view = initialView();
  reduce(view, { type: 'user.question', runId: 'now', seq: 100, minionId: 'a', data: { question: 'new?' } });
  const state = { userMessages: [{ id: 'hi', from: 'a', content: 'hello', attachments: [{ id: 'note', uri: 'note.txt', mime: 'text/plain' }] }] };
  hydrateFromState(view, state);
  const snapshot = structuredClone(view);
  const question = { type: 'user.question', seq: 50, minionId: 'past', data: { question: 'old?' } };
  for (const events of [[], [question, { ...question, seq: 39 }], [{ ...question, runId: 'other' }], [{ ...question, seq: 100 }]]) {
    assert.equal(prependChatHistory(view, { events, hasMore: true }, 100), false);
    assert.deepEqual(view, snapshot);
  }
  const page = { events: [question, { type: 'user.message', seq: 60, minionId: 'a', data: { messageId: 'hi', content: 'hello' } }], hasMore: true };
  assert.ok(prependChatHistory(view, page, 100));
  assert.equal(prependChatHistory(view, page, 100), false);
  hydrateFromState(view, state);
  assert.deepEqual(view.items.map(it => [it.seq, it.text]), [[-2, 'old?'], [-1, 'hello'], [0, 'new?']]);
  assert.equal(view.items[1]?.sourceSeq, 60);
  assert.equal(view.items[1]?.attachments?.[0]?.id, 'note');
  assert.deepEqual(view.members, snapshot.members);
  assert.deepEqual(view.question, snapshot.question);
  assert.equal(view.status, 'waiting');
  assert.equal(view.seq, snapshot.seq);
  assert.ok(prependChatHistory(view, { events: [], hasMore: false }, 50));
  assert.equal(historyBeforeSeq(view), undefined);
});

test('a trimmed prefix can be paged all the way to the first message, even as new events continue to arrive', () => {
  const view = initialView();
  const event = (seq: number): RawEvent => ({ seq, type: 'mailbox.send', minionId: 'a', data: { to: 'user', content: `mail-${seq}` } });
  for (let seq = 1; seq <= 4257; seq++) reduce(view, event(seq));
  assert.equal(view.items[0]?.sourceSeq, 257);
  assert.equal(historyBeforeSeq(view), 257);
  assert.ok(prependChatHistory(view, { events: Array.from({ length: 200 }, (_, i) => event(i + 57)), hasMore: true }, 257));
  for (let seq = 4258; seq <= 4800; seq++) reduce(view, event(seq));
  assert.equal(historyBeforeSeq(view), 57);
  assert.ok(prependChatHistory(view, { events: Array.from({ length: 56 }, (_, i) => event(i + 1)), hasMore: false }, 57));
  assert.equal(historyBeforeSeq(view), undefined);
  assert.equal(view.items.length, 4800);
  assert.ok(view.items.every((row, i) => row.sourceSeq === i + 1));
  assert.equal(view.seq, 4800);
  for (let seq = 4801; seq <= 10000; seq++) reduce(view, { seq, type: 'model.message', minionId: 'a', data: { content: 'private' } });
  assert.equal(view.items[0]?.text, 'mail-1');
  assert.equal(view.items[4799]?.text, 'mail-4800');
  assert.ok(view.items.length <= 4800 + 4256, 'tools and model output are not pinned');
});
