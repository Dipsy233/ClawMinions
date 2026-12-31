import assert from 'node:assert/strict';
import { test } from 'node:test';
import { initialView } from '@claw-view';
import { canAnswerInRoom, questionKey } from '@claw-web/lib/chatModel';
import { memberActivity } from '@claw-web/lib/format';
import { canReadRoom, mobileDelivery, submissionKey } from './chatControls';
import {
  answerDraftKey, beginMobileDraftSend, buildMobileDraftKey, collectMobileAttachments,
  forwardMobileAttachments, getMobileRoomDraft, updateMobileDraft,
} from './mobileDrafts';
import type { AttachmentRef, MobileDraftAttachment } from '../../types/lan';
import { hydrateRuntimeSnapshot } from '../connection/runtimeSnapshot';

function collaboration() {
  const view = initialView();
  hydrateRuntimeSnapshot(view, {
    type: 'session_snapshot', runId: 'run', status: 'running',
    members: [
      { id: 'root', name: 'Coordinator', status: 'running' },
      { id: 'a', name: 'A', status: 'waiting' },
      { id: 'b', name: 'B', status: 'idle' },
    ],
    waitStates: { a: { waitingFor: ['b'], waitTargets: ['b'] } }, pendingMessages: { a: 2 },
  });
  return view;
}

test('target and mailbox hint match in team, DM and member rooms; stale directed recipients never reroute', () => {
  const view = collaboration();
  const member = view.members.a!;
  assert.equal(memberActivity(view, member).tone, 'peer-wait');
  assert.match(memberActivity(view, member).pending, /2/);
  for (const room of ['member:a', 'dm', 'team']) {
    const delivery = mobileDelivery(view, room, 'a', true);
    assert.equal(delivery.targetId, 'a');
    assert.match(delivery.hint, /不解除等待/);
    assert.equal(delivery.blocked, false);
  }
  member.waitState = undefined;
  assert.equal(memberActivity(view, member).tone, 'waiting');
  assert.doesNotMatch(mobileDelivery(view, 'member:a', '', true).hint, /不解除等待/);
  member.status = 'retired';
  assert.equal(mobileDelivery(view, 'team', 'a', false).blocked, true);
  assert.equal(mobileDelivery(view, 'member:a', '', false).blocked, true);
  assert.equal(mobileDelivery(view, 'team', 'b', false).targetId, 'b');
});

test('only a blank inbox draft can follow new explicit mail; manual recipients outlive the lock', () => {
  const view = collaboration();
  const key = buildMobileDraftKey('run', 'dm', 'follow');
  const mail = { seq: 1, at: 1, kind: 'msg' as const, text: 'hi', from: 'a', to: 'user' };
  view.items.push(mail, { ...mail, seq: 2, from: 'b', to: 'a' }, { ...mail, seq: 3, kind: 'notify', from: 'b' },
    { ...mail, seq: 4, kind: 'ask', from: 'b' });
  const automatic = mobileDelivery(view, 'dm', '', true);
  assert.equal(automatic.targetId, 'a');
  assert.equal(mobileDelivery(view, 'dm', '', false).defaultId, 'root');
  assert.equal(mobileDelivery(view, 'dm', '', true, 'root').targetId, undefined);
  assert.equal(mobileDelivery(view, 'dm', 'root', true).targetId, 'root');
  assert.equal(mobileDelivery(view, 'team', '', true).defaultId, 'root');
  updateMobileDraft(key, { text: 'for A' }, automatic.defaultId);
  view.items.push({ ...mail, seq: 5, from: 'b' });
  const next = mobileDelivery(view, 'dm', '', true);
  assert.equal(next.targetId, 'b');
  updateMobileDraft(key, { text: 'still for A' }, next.defaultId);
  updateMobileDraft(key, draft => {
    assert.equal(draft.recipientAtStart, 'a');
    assert.equal(mobileDelivery(view, 'dm', '', true, draft.recipientAtStart).targetId, 'a');
    return { ...draft, text: '' };
  });
  updateMobileDraft(key, { preparing: true }, next.defaultId);
  updateMobileDraft(key, draft => {
    assert.equal(draft.recipientAtStart, 'b');
    return { ...draft, text: 'explicit', preparing: false, targetId: 'a' };
  });
  beginMobileDraftSend(key, false)!(true);
  updateMobileDraft(key, draft => {
    assert.equal(draft.targetId, 'a');
    assert.equal(draft.recipientAtStart, undefined);
    return { ...draft, text: 'again' };
  });
  beginMobileDraftSend(key, true)!(true);
  updateMobileDraft(key, draft => {
    assert.equal(draft.targetId, undefined);
    assert.equal(draft.recipientAtStart, undefined);
    return draft;
  });
});

test('answer destinations and pre-upload submission identity track merged senders and session, not only text', () => {
  const view = collaboration();
  const normal = submissionKey(view, 'pc');
  view.status = 'waiting';
  assert.equal(mobileDelivery(view, 'team', '', false).blocked, true);
  view.question = { text: 'Proceed?', at: 42, actorId: 'b', actorIds: ['b'], interrupted: [] };
  const pending = submissionKey(view, 'pc');
  assert.notEqual(normal, pending);
  assert.equal(canAnswerInRoom(view, 'member:a'), false);
  assert.equal(canAnswerInRoom(view, 'member:b'), true);
  assert.equal(canAnswerInRoom(view, 'team'), true);
  view.question.actorIds = ['b', 'a'];
  assert.equal(canAnswerInRoom(view, 'member:a'), true);
  assert.notEqual(submissionKey(view, 'pc'), pending);
  const merged = submissionKey(view, 'pc');
  assert.notEqual(submissionKey(view, 'another pc'), merged);
  view.question.at++;
  assert.notEqual(submissionKey(view, 'pc'), merged);
});

test('question draft and identity stay in memory, sending it does not clear the normal room draft', t => {
  let stored = '';
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    setItem: (_key: string, value: string) => { stored = value; },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const view = collaboration();
  view.status = 'waiting';
  view.question = { text: 'private-question', at: 42, actorId: 'b', interrupted: [] };
  const ordinary = buildMobileDraftKey('run', 'dm', 'pc');
  const answer = answerDraftKey('pc', questionKey(view));
  updateMobileDraft(ordinary, { text: 'ordinary', targetId: 'a' });
  updateMobileDraft(answer, { text: 'private-answer', choice: 'A' });
  assert.match(stored, /ordinary/);
  assert.doesNotMatch(stored, /private-|choice|targetId/);
  const finishAnswer = beginMobileDraftSend(answer, true);
  assert.ok(finishAnswer);
  assert.equal(beginMobileDraftSend(answer, true), undefined, 'same answer cannot be submitted again in another room');
  finishAnswer(false);
  const retry = beginMobileDraftSend(answer, true);
  assert.ok(retry);
  retry(true);
  assert.equal(beginMobileDraftSend(answer, true), undefined, 'acknowledged answer was cleared');
  assert.equal(getMobileRoomDraft('run', 'dm', 'pc'), 'ordinary');

  const finish = beginMobileDraftSend(ordinary, false);
  assert.ok(finish);
  updateMobileDraft(ordinary, { text: 'new input' });
  finish(true);
  assert.equal(getMobileRoomDraft('run', 'dm', 'pc'), 'new input');
  const next = beginMobileDraftSend(ordinary, false);
  assert.ok(next);
  next(true);
  updateMobileDraft(ordinary, previous => {
    assert.equal(previous.targetId, 'a');
    assert.equal(previous.text, '');
    return { text: '' };
  });
});

test('only the visible, synchronized and unfiltered tail advances unread position', () => {
  assert.equal(canReadRoom(true, true, true, ''), true);
  assert.equal(canReadRoom(false, true, true, ''), false);
  assert.equal(canReadRoom(true, false, true, ''), false);
  assert.equal(canReadRoom(true, true, false, ''), false);
  assert.equal(canReadRoom(true, true, true, 'query'), false);
  assert.equal(canReadRoom(true, true, true, '', true), false);
});

test('forward appends full versioned refs without quoting or retargeting; only local photos upload', async () => {
  const key = buildMobileDraftKey('run', 'team', 'pc');
  const local: MobileDraftAttachment = {
    localId: 'upload', name: 'photo.png', mime: 'image/png', bytes: new Uint8Array([1]), previewUrl: 'local',
  };
  const image: AttachmentRef = {
    id: 'photo', kind: 'workspace', uri: 'photo.png', mime: 'image/png', sha256: 'a'.repeat(64), bytes: 128,
  };
  const changed = { ...image, sha256: 'b'.repeat(64) };
  const id = `${'c'.repeat(64)}.txt`;
  const text: AttachmentRef = {
    id, kind: 'staged', uri: `attachment://${id}`, sha256: 'c'.repeat(64), mime: 'text/plain',
    bytes: 7, name: 'notes.md', caption: 'review',
  };
  updateMobileDraft(key, { targetId: 'a', text: 'keep', attachments: [local] });
  forwardMobileAttachments(key, 'A', [image, text]);
  forwardMobileAttachments(key, 'A', [{ ...image, name: 'alias' }, changed, text]);
  assert.throws(() => forwardMobileAttachments(key, 'A', [{ ...image, sha256: undefined }]), /版本/);
  let items: MobileDraftAttachment[] = [];
  updateMobileDraft(key, draft => {
    assert.equal(draft.targetId, 'a');
    assert.equal(draft.text, 'keep');
    assert.equal(draft.replyTo, undefined);
    items = draft.attachments!;
    return { text: '' };
  });
  assert.equal(items.length, 4);
  let uploads = 0;
  const upload = async () => { uploads++; return { ...image, id: 'uploaded' }; };
  await assert.rejects(collectMobileAttachments(items, 'B', () => {}, upload), /跨工作区/);
  assert.equal(uploads, 0);
  const refs = await collectMobileAttachments(items, 'A', () => {}, upload);
  assert.deepEqual(refs, [{ ...image, id: 'uploaded' }, image, text, changed]);
  assert.equal(uploads, 1);
});
