import { useSyncExternalStore } from 'react';

const DRAFT_STORAGE_KEY = 'clawminions.mobile.drafts.v1';

type DraftMap = Record<string, string>;

function loadStoredDrafts(): DraftMap {
  try {
    const raw = globalThis.localStorage?.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: DraftMap = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function persistDrafts(drafts: DraftMap): void {
  try {
    globalThis.localStorage?.setItem(DRAFT_STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    /* ignore storage quota */
  }
}

let currentDrafts: DraftMap = loadStoredDrafts();
const listeners = new Set<() => void>();

export function buildMobileDraftKey(runId: string | undefined, room: string): string {
  return `${runId || 'blank'}:${room}`;
}

export function getMobileRoomDraft(runId: string | undefined, room: string): string {
  return currentDrafts[buildMobileDraftKey(runId, room)] ?? '';
}

export function setMobileRoomDraft(runId: string | undefined, room: string, value: string): void {
  const key = buildMobileDraftKey(runId, room);
  const prev = currentDrafts[key] ?? '';
  if (prev === value) return;
  const next = { ...currentDrafts };
  if (value) {
    next[key] = value;
  } else {
    delete next[key];
  }
  currentDrafts = next;
  persistDrafts(next);
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DraftMap {
  return currentDrafts;
}

export function useMobileDrafts(): DraftMap {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
