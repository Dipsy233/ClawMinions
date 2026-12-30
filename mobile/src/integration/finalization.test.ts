import assert from 'node:assert/strict';
import test from 'node:test';
import { initialView, reduce, traceWaitChain } from '../../../src/presentation/view/index';
import { traceWaitChain as tuiTraceWaitChain } from '../../../src/tui/index';
import { fromRawProfile, buildProfilePayload } from '@claw-web/lib/mobileModelDraft';
import type { RawModelProfilePayload } from '../types/lan';
import { buildMobileDraftKey, getMobileRoomDraft, updateMobileDraft } from '../features/chat/mobileDrafts';

test('real LAN profile projection round-trips output limits and preserves private advanced fields', async () => {
  const projectorPath = '../../../desktop/bridge/lan/lan-projector.mjs';
  const rpcPath = '../../../desktop/bridge/lan/lan-rpc.mjs';
  const { createLanProjector } = await import(projectorPath);
  const { mergeLanSavedProfileWithExisting } = await import(rpcPath);
  const projector = createLanProjector({ bridge: {}, claw: {}, getSessionId: () => '' });
  const original = {
    name: 'LAN round-trip', protocol: 'openai-chat', baseUrl: 'https://example.com/v1',
    apiKey: 'private-test-key', maxTokens: 4096, defaultModel: 'main',
    models: { main: { model: 'test-model', maxTokens: 8192, contextWindowTokens: 100000,
      thinkingLevel: 'high', stream: false, headers: { Authorization: 'private-header' },
      requestOptions: { temperature: 0.2 }, outputCostPerMillion: 5 } },
  };
  const projected = projector.projectLanRawProfilePayload({ id: 'roundtrip', source: 'project', raw: original }) as RawModelProfilePayload;
  assert.doesNotMatch(JSON.stringify(projected), /private-test-key|private-header/);
  const form = fromRawProfile(projected);
  assert.equal(form.aliases[0]?.maxTokens, '8192');
  form.name = 'Changed on mobile';
  const built = buildProfilePayload(form);
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const merged = mergeLanSavedProfileWithExisting(built.payload, original, { keepExistingApiKey: true });
  assert.deepEqual(merged, { ...original, name: 'Changed on mobile' });
});

test('shared and TUI wait-chain projections accept convergent DAGs and detect back edges', () => {
  const view = initialView();
  for (const id of ['A', 'B', 'C', 'D']) {
    reduce(view, { type: 'minion.spawn', minionId: id, data: { name: id, parentId: null } });
  }
  const wait = (id: string, waitingFor: string[]) => {
    view.members[id]!.waitState = { waitingFor, mode: 'all' } as NonNullable<typeof view.members[string]>['waitState'];
  };
  wait('A', ['B', 'C']); wait('B', ['D']); wait('C', ['D']);
  assert.deepEqual(traceWaitChain(view, 'A'), { chain: ['B', 'D', 'C'], hasCycle: false });
  assert.equal(tuiTraceWaitChain, traceWaitChain);
  wait('D', ['A']);
  assert.equal(traceWaitChain(view, 'A').hasCycle, true);
  wait('D', ['D']);
  assert.equal(traceWaitChain(view, 'D').hasCycle, true);
});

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
