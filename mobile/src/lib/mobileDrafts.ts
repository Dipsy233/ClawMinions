import { useSyncExternalStore } from 'react';
import type { ReplyQuoteRef } from '@claw-web/lib/chatModel';
import type { MobileDraftAttachment } from '../types/lan';

const DRAFT_STORAGE_KEY = 'clawminions.mobile.drafts.v2';

export interface MobileRoomDraft {
  text: string;
  attachments?: MobileDraftAttachment[];
  replyTo?: ReplyQuoteRef;
  targetId?: string;
  choice?: string;
  preparing?: boolean;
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
): void {
  const previous = currentDrafts[key] ?? { text: '' };
  const next = typeof update === 'function' ? update(previous) : { ...previous, ...update };
  const retained = new Set(next.attachments?.map(item => item.previewUrl));
  for (const item of previous.attachments ?? []) {
    if (!retained.has(item.previewUrl)) releaseMobileAttachment(item);
  }
  currentDrafts = { ...currentDrafts, [key]: next };
  if (!next.text && !next.attachments?.length && !next.replyTo && !next.targetId && !next.choice && !next.preparing) {
    delete currentDrafts[key];
  }
  try {
    const texts = Object.fromEntries(Object.entries(currentDrafts)
      .filter(([draftKey, draft]) => !draftKey.startsWith('answer:') && draft.text)
      .map(([draftKey, draft]) => [draftKey, { text: draft.text }]));
    globalThis.localStorage?.setItem(DRAFT_STORAGE_KEY, JSON.stringify(texts));
  } catch {
    /* Storage quotas must not prevent editing. */
  }
  for (const listener of listeners) listener();
}

export function releaseMobileAttachment(item: MobileDraftAttachment): void {
  if (item.previewUrl.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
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
