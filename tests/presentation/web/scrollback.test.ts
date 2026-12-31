import test from 'node:test';
import assert from 'node:assert/strict';
import { initialView, prependChatHistory, reduce, type RawEvent } from '../../../src/presentation/view/index.js';
import {
  buildRoomFeed, countRoomUnread, formatOutgoingReplyQuote, parseLeadingReplyQuote, quoteRefSeq,
  resolveDefaultDmTarget, resolveQuoteSeq,
} from '../../../src/presentation/web/lib/chatModel.js';

const mail = (seq: number, from = 'alice', to = 'user'): RawEvent => ({
  seq, minionId: from, type: 'mailbox.send', data: { messageId: `mail${seq}`, content: `text${seq}`, to },
});

test('scrollback refreshes room filters without increasing unread counts or redirecting the next DM', () => {
  const view = initialView();
  reduce(view, { seq: 100, type: 'minion.spawn', minionId: 'root', data: { parentId: null } });
  reduce(view, mail(101));
  reduce(view, mail(102, 'bob', 'alice'));
  reduce(view, { seq: 103, type: 'user.notify', minionId: 'bob', data: { message: 'notice' } });
  reduce(view, { seq: 104, type: 'user.question', minionId: 'bob', data: { question: 'ok?' } });
  const unread = countRoomUnread(view, 'dm', -1);
  const before = buildRoomFeed(view, 'dm');
  assert.equal(resolveDefaultDmTarget(view, true), 'alice');
  assert.equal(resolveDefaultDmTarget(view, false), 'root');
  const events = [mail(3, 'bob'), mail(4, 'bob', 'alice')];
  assert.ok(prependChatHistory(view, { events, hasMore: false }, 100));
  assert.equal(buildRoomFeed(view, 'dm').length, before.length + 1);
  assert.equal(buildRoomFeed(view, 'dm', { searchQuery: 'text4' }).length, 0);
  assert.equal(buildRoomFeed(view, 'team', { searchQuery: 'text4' }).length, 1);
  assert.equal(countRoomUnread(view, 'dm', -1), unread);
  assert.equal(resolveDefaultDmTarget(view, true), 'alice');
  reduce(view, mail(105, 'bob'));
  assert.equal(countRoomUnread(view, 'dm', -1), unread + 1);
  assert.equal(resolveDefaultDmTarget(view, true), 'bob');
  view.members.bob!.status = 'retired';
  assert.equal(resolveDefaultDmTarget(view, true), 'alice');
});

test('quoted mail resolves by ledger event after paging, replay or a split delivery mirror; old numeric links still work', () => {
  const view = initialView();
  const delivery = mail(12);
  const mirror = { ...delivery, type: 'user.message', seq: 13 };
  reduce(view, mail(50));
  assert.ok(prependChatHistory(view, { events: [mirror], hasMore: true }, 50));
  const source = view.items[0]!;
  assert.equal(source.seq, -1);
  const ref = quoteRefSeq(source);
  const text = formatOutgoingReplyQuote({ seq: ref, senderName: 'label', senderId: 'alice', excerpt: source.text }, 'reply');
  assert.equal(text, '> [@alice #e13]: text12\n\nreply');
  const { quote, body } = parseLeadingReplyQuote(text);
  assert.equal(body, 'reply');
  assert.equal(quote?.seq, ref);
  assert.equal(resolveQuoteSeq(view, ref), -1);
  assert.ok(prependChatHistory(view, { events: [mail(1), delivery], hasMore: false }, 13));
  assert.equal(resolveQuoteSeq(view, ref), -1);
  const canonicalRef = quoteRefSeq(view.items[1]!);
  const reopened = initialView();
  for (const event of [mail(1), delivery, mirror, mail(50)]) reduce(reopened, event);
  assert.equal(resolveQuoteSeq(reopened, ref), 1);
  assert.equal(resolveQuoteSeq(reopened, canonicalRef), 1);
  assert.equal(resolveQuoteSeq(reopened, parseLeadingReplyQuote('> [@alice #0]: legacy').quote!.seq!), 0);
  assert.equal(parseLeadingReplyQuote('> [@alice]: quote').quote?.seq, undefined);
  assert.equal(resolveQuoteSeq(reopened, -1), undefined);
  assert.equal(resolveQuoteSeq(reopened, 999), undefined);
});
