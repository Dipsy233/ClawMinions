import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build } from '../tests/helpers/bundle.mjs';

const bundle = await build({
  stdin: { contents: `export { computeLiveRoomFocusAndAttention } from './src/components/chat/liveRoomFocus';
    export { initialView, hydrateFromState } from '@claw-view';`, resolveDir: resolve('desktop'), loader: 'ts' },
  absWorkingDir: resolve('desktop'), bundle: true, write: false, platform: 'node', format: 'cjs', logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const { computeLiveRoomFocusAndAttention, initialView, hydrateFromState } = mod.exports;

test('a question mark in an inbox message is not a pending question or a delivery signal', () => {
  const view = initialView();
  view.status = 'completed';
  const item = { seq: 1, kind: 'msg', from: 'worker', to: 'user', text: '还有问题吗？' };
  view.items.push(item);
  const { focus, attention } = computeLiveRoomFocusAndAttention({
    view, allMembers: [{ touchedFiles: ['src/a.ts'] }], members: [], workers: [], liveFeedEntries: [{ kind: 'item', item }],
  });
  assert.equal(focus.tone, 'done');
  assert.equal(focus.detail, '本轮运行已结束 · 变更 1 个文件');
  assert.equal(attention, undefined);
});

test('wait progress survives requeue, and a retained wait never hides a retryable failure', () => {
  const view = initialView();
  const state = {
    rootId: 'root', status: 'running',
    minions: [
      { id: 'root', name: 'Leader', status: 'waiting' },
      { id: 'a', name: 'Alice', status: 'queued' },
      { id: 'b', name: 'Bob', status: 'idle', retryable: false },
    ],
    waitStates: { root: { waitingFor: ['b'], waitTargets: ['a', 'b'], waitMode: 'all' } },
  };
  function focus() {
    hydrateFromState(view, state);
    const members = Object.values(view.members);
    return computeLiveRoomFocusAndAttention({
      view, allMembers: members, members, workers: [], liveFeedEntries: [],
    }).focus;
  }
  assert.match(focus().detail, /Bob.*1\/2/);
  state.status = 'stopped';
  assert.equal(focus().tone, 'stopped');
  assert.equal(focus().retryMemberId, undefined);
  Object.assign(state.minions[2], { status: 'failed', retryable: true });
  assert.equal(focus().retryMemberId, 'b');
  assert.deepEqual(view.members.root.waitState.waitingFor, ['b']);
});
