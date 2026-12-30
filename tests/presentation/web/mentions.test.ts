import assert from 'node:assert/strict';
import test from 'node:test';
import { ensureMember, initialView } from '../../../src/presentation/view/index.js';
import { buildRoomFeed } from '../../../src/presentation/web/lib/chatModel.js';
import { tokenizeMentions, type MemberIdentity } from '../../../src/presentation/web/lib/mentions.js';

function identity(overrides: Partial<MemberIdentity> & Pick<MemberIdentity, 'id' | 'label' | 'aliases'>): MemberIdentity {
  return {
    face: '•ᴗ•', cls: 'a0', color: 'var(--p)', ...overrides,
  };
}

test('mobile feed merges consecutive multi-recipient sends and keeps member rooms single-recipient', () => {
  const view = initialView();
  view.runId = 'run-mobile-group';
  view.status = 'running';
  Object.assign(ensureMember(view, 'minion-0', 1000), { name: 'orchestrator', status: 'idle' });
  Object.assign(ensureMember(view, 'minion-1', 1000), { name: 'nav', parentId: 'minion-0', status: 'idle' });
  Object.assign(ensureMember(view, 'minion-2', 1000), { name: 'theme', parentId: 'minion-0', status: 'idle' });
  view.items = [
    { seq: 1, at: 5000, kind: 'user', from: 'user', to: 'minion-1', text: '一起看下' },
    { seq: 2, at: 5000, kind: 'user', from: 'user', to: 'minion-2', text: '一起看下' },
    { seq: 3, at: 6000, kind: 'msg', from: 'minion-0', to: 'minion-1', text: '请 @nav 和 @theme 处理' },
    { seq: 4, at: 6000, kind: 'msg', from: 'minion-0', to: 'minion-2', text: '请 @nav 和 @theme 处理' },
  ];
  view.seq = 4;

  const team = buildRoomFeed(view, 'team');
  assert.equal(team.length, 2);
  const first = team[0]!;
  const second = team[1]!;
  assert.equal(first.kind, 'item');
  assert.equal(second.kind, 'item');
  if (first.kind !== 'item' || second.kind !== 'item') return;
  assert.deepEqual(first.mergedTo, ['minion-1', 'minion-2']);
  assert.deepEqual(second.mergedTo, ['minion-1', 'minion-2']);
  const memberRoom = buildRoomFeed(view, 'member:minion-2');
  assert.equal(memberRoom.length, 2);
  assert.equal(memberRoom.every(entry => entry.kind === 'item' && entry.mergedTo === undefined), true);
});

test('mobile mention tokenizer matches aliases case-insensitively and skips emails or embedded words', () => {
  const identities = [
    identity({ id: 'user', label: '你', aliases: ['user', 'you', '你'], cls: 'ayou', color: 'var(--y)', isUser: true }),
    identity({ id: 'minion-1', label: 'nav', aliases: ['nav', 'minion-1'], cls: 'a0' }),
    identity({ id: 'minion-2', label: 'theme', aliases: ['theme', 'minion-2'], cls: 'a1', color: 'var(--b2)' }),
  ];
  const parts = tokenizeMentions('@Nav 找 @theme，不要匹配 a@nav.com 或 @nav2', identities);
  assert.deepEqual(
    parts.filter(part => part.type === 'mention').map(part => `${part.text}=>${part.identity.label}`),
    ['@Nav=>nav', '@theme=>theme'],
  );
  assert.equal(parts.map(part => (part.type === 'text' ? part.text : part.text)).join(''), '@Nav 找 @theme，不要匹配 a@nav.com 或 @nav2');
});