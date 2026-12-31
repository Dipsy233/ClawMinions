import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialView, type ConvItem } from '@claw-view';
import { quoteRefSeq, resolveQuoteSeq, type FeedEntry } from '@claw-web/lib/chatModel';
import { CHAT_PAGE, chatWindow, entrySeq, findQuote } from './chatWindow';

function message(seq: number): ConvItem {
  return { seq, at: 1, kind: 'msg', from: 'a', to: 'user', text: `${seq}` };
}
function messages(count: number, from = 1): FeedEntry[] {
  return Array.from({ length: count }, (_, i) => ({ kind: 'item', item: message(from + i) }));
}

test('older and newer windows overlap without an unbounded DOM or losing rows to streaming', () => {
  const entries = messages(1011);
  const tail = chatWindow(entries);
  assert.equal(tail.rows.length, CHAT_PAGE);
  assert.equal(tail.newer, 0);
  const anchor = { seq: entrySeq(tail.rows[0]!), offset: -CHAT_PAGE };
  const first = chatWindow(entries, anchor);
  entries.push(...messages(352, 1012));
  const detached = chatWindow(entries, anchor);
  assert.deepEqual(detached.rows, first.rows);
  assert.equal(detached.newer, 352);
  const seen = new Set(detached.rows);
  let page = detached;
  for (let i = 0; page.older && i < 20; i++) {
    page = chatWindow(entries, { seq: entrySeq(page.rows[0]!), offset: -CHAT_PAGE });
    assert.ok(page.rows.length <= CHAT_PAGE * 2);
    page.rows.forEach(row => seen.add(row));
  }
  assert.equal(page.older, 0);
  assert.equal(seen.size, 1011);
  for (let i = 0; page.newer && i < 20; i++) {
    page = chatWindow(entries, { seq: entrySeq(page.rows[0]!), offset: CHAT_PAGE });
    page.rows.forEach(row => seen.add(row));
  }
  assert.equal(page.newer, 0);
  assert.equal(seen.size, entries.length);
});

test('a filtered history page can be empty, sparse, or start with a negative projection key', () => {
  const anchor = { seq: 100, offset: -CHAT_PAGE };
  assert.deepEqual(chatWindow([], anchor), { rows: [], newer: 0, older: 0 });
  const rows: FeedEntry[] = [
    ...messages(160, -160),
    { kind: 'team_join', key: 'j', seq: 100, at: 1, memberIds: ['b'] },
    ...messages(8, 150),
  ];
  const page = chatWindow(rows, anchor);
  assert.equal(page.older, 40);
  assert.equal(entrySeq(page.rows[0]!), -120);
  assert.equal(entrySeq(page.rows[120]!), 100);
  assert.equal(entrySeq(chatWindow(rows, { seq: -1, offset: -60 }).rows[60]!), -1);
});

test('a durable quote can land on a merged scrollback entry with projected seq -1', () => {
  const view = initialView();
  const older = { ...message(-2), sourceSeq: 60 };
  const original = { ...message(-1), sourceSeq: 63 };
  const ref = quoteRefSeq(original);
  assert.equal(resolveQuoteSeq(view, ref), undefined);
  view.items.push(older, original);
  const merged: FeedEntry = { kind: 'item', item: older, mergedSeqs: [-2, -1] };
  const seq = resolveQuoteSeq(view, ref);
  assert.equal(seq, -1);
  assert.equal(findQuote([merged], seq!), merged);
  assert.equal(resolveQuoteSeq(view, -1), undefined);
});
