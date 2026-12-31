import { useSyncExternalStore } from 'react';
import type { ReplyQuoteRef } from '@claw-web/lib/chatModel';
import { attachmentVersion, isSupportedAttachment } from '@claw-web/lib/attachments';
import type { AttachmentRef, MobileDraftAttachment } from '../../types/lan';

const DRAFT_STORAGE_KEY = 'clawminions.mobile.drafts.v2';
export const MAX_DRAFT_ATTACHMENTS = 12;

export interface MobileRoomDraft {
  text: string;
  attachments?: MobileDraftAttachment[];
  replyTo?: ReplyQuoteRef;
  targetId?: string;
  /** The automatic DM target at first edit, independent of the manual selection preference. */
  recipientAtStart?: string;
  choice?: string;
  preparing?: boolean;
  sending?: boolean;
}

type DraftMap = Record<string, MobileRoomDraft>;

function loadStoredDrafts(): DraftMap {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(DRAFT_STORAGE_KEY) || '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: DraftMap = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === 'object' && typeof value.text === 'string') {
        // Only restore text. Blob URLs and attachment bytes belong to this page lifetime.
        out[key] = { text: value.text };
      }
    }
    return out;
  } catch {
    return {};
  }
}

let currentDrafts: DraftMap = loadStoredDrafts();
const listeners = new Set<() => void>();

export function buildMobileDraftKey(runId: string | undefined, room: string, scope = ''): string {
  return JSON.stringify([scope, runId || 'blank', room]);
}

// The key can contain a question and asker IDs. Never persist answer drafts or their keys.
export function answerDraftKey(scope: string, question: string): string {
  return `answer:${JSON.stringify([scope, question])}`;
}

export function getMobileRoomDraft(runId: string | undefined, room: string, scope = ''): string {
  return currentDrafts[buildMobileDraftKey(runId, room, scope)]?.text ?? '';
}

export function updateMobileDraft(
  key: string,
  update: Partial<MobileRoomDraft> | ((previous: MobileRoomDraft) => MobileRoomDraft),
  dmDefaultId?: string,
): void {
  const previous = currentDrafts[key] ?? { text: '' };
  const next = typeof update === 'function' ? update(previous) : { ...previous, ...update };
  if (next.targetId || !(next.text || next.preparing || next.attachments?.length || next.replyTo)) {
    delete next.recipientAtStart;
  } else if (dmDefaultId) next.recipientAtStart ??= dmDefaultId;
  const retained = new Set(next.attachments?.map(item => item.localId));
  for (const item of previous.attachments ?? []) {
    if (!retained.has(item.localId)) releaseMobileAttachment(item);
  }
  currentDrafts = { ...currentDrafts, [key]: next };
  if (!next.text && !next.attachments?.length && !next.replyTo && !next.targetId && !next.choice && !next.preparing && !next.sending) {
    delete currentDrafts[key];
  }
  if (next.text !== previous.text && !key.startsWith('answer:')) persistDraftTexts();
  for (const listener of listeners) listener();
}

function persistDraftTexts(): void {
  try {
    const texts = Object.fromEntries(Object.entries(currentDrafts)
      .filter(([draftKey, draft]) => !draftKey.startsWith('answer:') && draft.text)
      .map(([draftKey, draft]) => [draftKey, { text: draft.text }]));
    globalThis.localStorage?.setItem(DRAFT_STORAGE_KEY, JSON.stringify(texts));
  } catch {
    /* Storage quotas must not prevent editing. */
  }
}

// A room can remount, or another room can display the same answer during an upload.
export function beginMobileDraftSend(key: string, resetTarget: boolean) {
  const draft = currentDrafts[key];
  if (!draft || draft.preparing || draft.sending) return;
  updateMobileDraft(key, { sending: true });
  const submitted = currentDrafts[key];
  return (sent: boolean) => {
    if (sent && currentDrafts[key] === submitted) {
      updateMobileDraft(key, () => ({ text: '', targetId: resetTarget ? '' : draft.targetId }));
    } else {
      updateMobileDraft(key, { sending: false });
    }
  };
}

export function releaseMobileAttachment(item: MobileDraftAttachment): void {
  if ('previewUrl' in item && item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
}

/** Forwarding appends only references. It does not quote, retarget or submit the draft. */
export function forwardMobileAttachments(key: string, scope: string, refs: AttachmentRef[], dmDefaultId?: string): void {
  updateMobileDraft(key, previous => {
    const attachments = [...(previous.attachments ?? [])];
    for (const ref of refs) {
      if (!isSupportedAttachment(ref)) throw new Error('附件类型不支持或缺少版本信息，无法转发');
      const localId = `forward:${attachmentVersion(ref)}`;
      if (attachments.some(item => item.localId === localId)) continue;
      attachments.push({ localId, ref, scope });
    }
    if (attachments.length > MAX_DRAFT_ATTACHMENTS) throw new Error(`每条消息最多可添加 ${MAX_DRAFT_ATTACHMENTS} 个附件`);
    return { ...previous, attachments };
  }, dmDefaultId);
}

export async function collectMobileAttachments(
  items: MobileDraftAttachment[],
  scope: string,
  verify: () => void,
  upload?: (bytes: Uint8Array, options: { mime: string; name?: string }) => Promise<AttachmentRef>,
): Promise<AttachmentRef[] | undefined> {
  if (!items.length) return;
  if (items.some(item => 'ref' in item && item.scope !== scope)) throw new Error('不能跨工作区或会话转发附件，请移除后重试');
  const refs: AttachmentRef[] = [];
  for (const item of items) {
    verify();
    if ('ref' in item) refs.push(item.ref);
    else {
      if (!upload) throw new Error('当前连接不支持上传图片');
      refs.push(await upload(item.bytes, { mime: item.mime, name: item.name }));
    }
  }
  return refs;
}

export function setMobileRoomDraft(runId: string | undefined, room: string, value: string, scope = ''): void {
  updateMobileDraft(buildMobileDraftKey(runId, room, scope), { text: value });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useMobileDrafts(): DraftMap {
  return useSyncExternalStore(subscribe, () => currentDrafts, () => currentDrafts);
}
