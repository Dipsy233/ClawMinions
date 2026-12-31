import assert from 'node:assert/strict';
import { test } from 'node:test';
import { attachmentPlaceholder } from '../../../src/core/types/index.js';
import { hydrateFromState, initialView, reduce, type AttachmentView } from '../../../src/presentation/view/index.js';
import { attachmentOnlyText, attachmentVersion, isSupportedAttachment, previewAttachmentText } from '../../../src/presentation/web/lib/attachments.js';
import { buildRoomFeed, formatOutgoingReplyQuote, getRoomLastPreview, quoteExcerpt } from '../../../src/presentation/web/lib/chatModel.js';
import { setActiveWordConfigOverride } from '../../../src/presentation/web/lib/format.js';

const image: AttachmentView = {
  kind: 'workspace', id: 'figure.png', uri: 'figure.png', mime: 'image/png', bytes: 84,
  sha256: 'a'.repeat(64), caption: 'Left pane',
};
const id = `${'b'.repeat(64)}.txt`;
const file: AttachmentView = {
  kind: 'staged', id, uri: `attachment://${id}`, mime: 'text/plain', bytes: 18,
  sha256: 'b'.repeat(64), name: 'results.md', caption: 'Final report',
};

test('attachment content versions ignore message labels; previews require supported, pinned data', () => {
  const renamed = { ...image, caption: 'right pane', name: 'capture.png' };
  assert.equal(attachmentVersion(image), attachmentVersion(renamed));
  assert.notEqual(attachmentVersion(image), attachmentVersion({ ...image, sha256: 'c'.repeat(64) }));
  assert.ok(isSupportedAttachment(image));
  assert.ok(isSupportedAttachment(file));
  assert.ok(!isSupportedAttachment({ ...image, sha256: undefined }));
  assert.ok(!isSupportedAttachment({ ...file, kind: 'workspace' }));
  assert.ok(!isSupportedAttachment({ ...file, mime: 'text/html' }));
});

test('text preview bounds layout, not characters: partial UTF-8 at the boundary is omitted', async () => {
  const prefix = 'a'.repeat(256 * 1024 - 1);
  const preview = await previewAttachmentText(new Blob([prefix, '页末']));
  assert.equal(preview.truncated, true);
  assert.equal(preview.text.length, prefix.length);
  assert.equal(preview.text.at(-1), 'a');
  assert.deepEqual(await previewAttachmentText(new Blob(['你好'])), { text: '你好', truncated: false });
  await assert.rejects(previewAttachmentText(new Blob([new Uint8Array([0xe9])])), TypeError);
});

test('UI and runtime agree on attachment-only protocol text, but the feed shows it only as a card', () => {
  for (const attachments of [[], [image], [file], [image, file]]) {
    const content = attachmentOnlyText(attachments);
    assert.equal(content, attachmentPlaceholder(attachments));
    if (!attachments.length) continue;
    const view = initialView();
    reduce(view, { type: 'runtime.start', minionId: 'a', data: { goal: content, attachments } });
    reduce(view, { type: 'minion.spawn', minionId: 'a', data: { initialMessage: content } });
    const data = { content, attachments, messageId: 'initial', to: 'a' };
    reduce(view, { type: 'mailbox.send', minionId: 'user', data });
    reduce(view, { type: 'user.resume', minionId: 'a', data: { answer: content, attachments } });
    const notes = view.items.filter(item => item.kind === 'user');
    assert.deepEqual(notes.map(item => [item.messageId, item.text, item.attachments]), [['initial', '', attachments]]);
    assert.equal(view.goal, content);
    assert.equal(data.content, content);
  }
  const view = initialView();
  reduce(view, { type: 'user.message', data: { content: '[Attachments]' } });
  reduce(view, { type: 'user.message', data: { content: '[Attachments] follow-up', attachments: [file] } });
  assert.deepEqual(view.items.map(item => item.text), ['[Attachments]', '[Attachments] follow-up']);
});

test('attachment filter and caption search respect room and recipient visibility', () => {
  const view = initialView();
  for (const [to, attachments] of [['b', [file]], ['user', [image]], ['user', []]] as const) {
    reduce(view, { type: 'mailbox.send', minionId: 'a', data: { content: 'same body', to, attachments } });
  }
  const opts = { typeFilter: 'attachment' } as const;
  assert.equal(buildRoomFeed(view, 'team', opts).length, 2);
  assert.equal(buildRoomFeed(view, 'dm', opts).length, 1);
  assert.equal(buildRoomFeed(view, 'dm', { typeFilter: 'inbox' }).length, 2);
  for (const searchQuery of ['FINAL report', 'results.md', 'text/plain', file.uri]) {
    assert.equal(buildRoomFeed(view, 'member:b', { ...opts, searchQuery }).length, 1);
    assert.equal(buildRoomFeed(view, 'dm', { ...opts, searchQuery }).length, 0);
  }
});

test('late event and snapshot attachments refresh a cached room without appending duplicate messages', () => {
  for (const source of ['mailbox.send', 'user.message', 'state']) {
    const view = initialView();
    const data = { to: 'user', messageId: 'original', content: '[Attachments]' };
    reduce(view, { type: 'mailbox.send', minionId: 'a', data });
    reduce(view, { type: 'mailbox.send', minionId: 'a', data: { ...data, messageId: 'other', content: 'plain' } });
    const filtered = () => buildRoomFeed(view, 'dm', { typeFilter: 'attachment' });
    assert.equal(filtered().length, 0);
    const previous = view.items[0];
    if (source === 'state') {
      hydrateFromState(view, { userMessages: [{ id: 'original', from: 'a', content: data.content, attachments: [file] }] });
    } else {
      reduce(view, { type: source, minionId: 'a', data: { ...data, attachments: [file] } });
    }
    assert.equal(view.items.length, 2);
    assert.notEqual(previous, view.items[0]);
    assert.equal(view.items[0]?.text, '');
    assert.equal(filtered().length, 1);
    const [entry] = filtered();
    assert.ok(entry?.kind === 'item');
    assert.deepEqual(entry.item.attachments, [file]);
  }
});

test('only matching attachment versions and labels coalesce across broadcasts and legacy replies', () => {
  const variants = [image, { ...image, sha256: 'c'.repeat(64) }, { ...image, name: 'new.png' }, { ...image, caption: 'other' }];
  for (const ref of variants) {
    const view = initialView();
    const legacy = initialView();
    const messages = [image, ref].map((att, index) => {
      const message = { from: 'a', content: 'review', attachments: [att] };
      reduce(view, { type: 'mailbox.send', data: { ...message, to: index ? 'c' : 'b' } });
      reduce(legacy, { type: 'user.message', data: message });
      return message;
    });
    const expected = ref === image ? 1 : 2;
    assert.equal(buildRoomFeed(view, 'team').length, expected);
    assert.equal(legacy.items.length, expected);
    if (expected === 2) {
      const snapshot = initialView();
      hydrateFromState(snapshot, { userMessages: messages.slice(0, 1) });
      hydrateFromState(snapshot, { userMessages: messages.slice(1) });
      hydrateFromState(snapshot, { userMessages: messages.slice(1) });
      assert.equal(snapshot.items.length, 2);
    }
  }
});

test('only previews are translated; text quotes retain names, not staged URIs or protocol placeholders', t => {
  t.after(() => setActiveWordConfigOverride(null));
  const view = initialView();
  const unnamed = { ...file, name: undefined, caption: undefined };
  reduce(view, { type: 'user.message', data: { from: 'a', content: '[Attachments]', attachments: [image, unnamed] } });
  const headers = [];
  for (const language of ['en', 'zh'] as const) {
    setActiveWordConfigOverride({ language });
    assert.equal(getRoomLastPreview(view, 'dm')?.text, language === 'en' ? '[Attachment ×2]' : '[附件 ×2]');
    assert.equal(quoteExcerpt('[Attachments]', [file]), '[results.md]');
    const excerpt = quoteExcerpt('abc '.repeat(60), [file]);
    assert.ok(excerpt.length <= 100 && excerpt.endsWith('[results.md]'));
    headers.push(formatOutgoingReplyQuote({ seq: 3, senderId: 'a', senderName: '显示名', excerpt: quoteExcerpt('', [unnamed]) }, 'OK'));
  }
  assert.equal(headers[0], headers[1]);
  assert.equal(headers[0], '> [@a #3]: [Attachment]\n\nOK');
});
