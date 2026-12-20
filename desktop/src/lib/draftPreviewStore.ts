import { useSyncExternalStore } from 'react';
import { getActiveWordConfig } from './format';

export interface DraftPreviewEntry {
  text: string;
  attachmentCount: number;
}

const EMPTY_PREVIEWS: Record<string, string> = Object.freeze({});

const storeByScope = new Map<string, Map<string, DraftPreviewEntry>>();
const snapshotCache = new Map<string, { lang: string; map: Record<string, string> }>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function buildDraftScopeKey(
  mode: 'demo' | 'live' | string,
  workspacePath?: string,
  runId?: string,
): string {
  if (mode === 'demo') return 'demo';
  return `live:${workspacePath ?? ''}:${runId ?? ''}`;
}

export function formatDraftPreviewText(entry: DraftPreviewEntry, language?: 'zh' | 'en'): string {
  const lang = language ?? getActiveWordConfig().language;
  const trimmed = entry.text.replace(/\s+/g, ' ').trim();
  const imgTag = entry.attachmentCount > 0 ? (lang === 'en' ? '[Image]' : '[图片]') : '';
  if (imgTag && trimmed) return `${imgTag} ${trimmed}`;
  if (imgTag) return imgTag;
  return trimmed;
}

export function setDraftPreview(
  scopeKey: string,
  room: string,
  text: string,
  attachmentCount = 0,
): void {
  if (!scopeKey || !room) return;
  const cleanText = text.replace(/\s+/g, ' ').trim();
  const cleanCount = Math.max(0, Math.floor(attachmentCount || 0));
  const hasContent = cleanText.length > 0 || cleanCount > 0;

  let roomMap = storeByScope.get(scopeKey);
  const prev = roomMap?.get(room);

  if (!hasContent) {
    if (!prev) return;
    roomMap!.delete(room);
    if (roomMap!.size === 0) storeByScope.delete(scopeKey);
    snapshotCache.delete(scopeKey);
    notify();
    return;
  }

  if (prev && prev.text === cleanText && prev.attachmentCount === cleanCount) {
    return;
  }

  if (!roomMap) {
    roomMap = new Map();
    storeByScope.set(scopeKey, roomMap);
  }
  roomMap.set(room, { text: cleanText, attachmentCount: cleanCount });
  snapshotCache.delete(scopeKey);
  notify();
}

export function clearDraftPreviews(scopeKey?: string): void {
  if (scopeKey) {
    if (!storeByScope.has(scopeKey)) return;
    storeByScope.delete(scopeKey);
    snapshotCache.delete(scopeKey);
    notify();
    return;
  }
  if (storeByScope.size === 0) return;
  storeByScope.clear();
  snapshotCache.clear();
  notify();
}

export function getDraftPreviewsSnapshot(scopeKey: string): Record<string, string> {
  if (!scopeKey) return EMPTY_PREVIEWS;
  const roomMap = storeByScope.get(scopeKey);
  if (!roomMap || roomMap.size === 0) return EMPTY_PREVIEWS;

  const lang = getActiveWordConfig().language;
  const cached = snapshotCache.get(scopeKey);
  if (cached && cached.lang === lang) return cached.map;

  const out: Record<string, string> = {};
  for (const [room, entry] of roomMap) {
    const formatted = formatDraftPreviewText(entry, lang);
    if (formatted) out[room] = formatted;
  }
  const map = Object.keys(out).length > 0 ? out : EMPTY_PREVIEWS;
  snapshotCache.set(scopeKey, { lang, map });
  return map;
}

export function subscribeDraftPreviews(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Subscribe to formatted draft preview strings (`room -> previewText`) for a given `scopeKey`
 * (e.g. `buildDraftScopeKey(mode, workspacePath, runId)` or `${mode}:${workspacePath}:${runId || ''}`).
 */
export function useDraftPreviews(scopeKey: string): Record<string, string> {
  return useSyncExternalStore(
    subscribeDraftPreviews,
    () => getDraftPreviewsSnapshot(scopeKey),
    () => EMPTY_PREVIEWS,
  );
}
