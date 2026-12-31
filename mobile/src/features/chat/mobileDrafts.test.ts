import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMobileDraftKey, getMobileRoomDraft, updateMobileDraft } from './mobileDrafts';

test('scoped mobile drafts retain attachments, recipient and quote across subscriptions and isolate PCs/workspaces', async () => {
  const a = buildMobileDraftKey('same-run', 'dm', 'pc-a:workspace-a');
  const b = buildMobileDraftKey('same-run', 'dm', 'pc-a:workspace-b');
  const c = buildMobileDraftKey('same-run', 'dm', 'pc-b:workspace-a');
  assert.notEqual(a, b); assert.notEqual(a, c);
  const attachment = { localId: 'test', bytes: new Uint8Array([1]), mime: 'image/png', name: 'test.png', previewUrl: URL.createObjectURL(new Blob(['test'])) };
  updateMobileDraft(a, { text: 'scope A', attachments: [attachment], targetId: 'peer', replyTo: { seq: 4, senderName: 'Peer', excerpt: 'summary' } });
  updateMobileDraft(b, { text: 'scope B' });
  assert.equal(getMobileRoomDraft('same-run', 'dm', 'pc-a:workspace-a'), 'scope A');
  assert.equal(getMobileRoomDraft('same-run', 'dm', 'pc-a:workspace-b'), 'scope B');
  updateMobileDraft(a, previous => {
    assert.equal(previous.attachments?.[0], attachment);
    assert.equal(previous.replyTo?.seq, 4);
    assert.equal(previous.targetId, 'peer');
    return { text: '' };
  });
  updateMobileDraft(b, { text: '' });
  await assert.rejects(fetch(attachment.previewUrl));
});
