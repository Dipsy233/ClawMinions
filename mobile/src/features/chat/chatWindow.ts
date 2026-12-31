import type { FeedEntry } from '@claw-web/lib/chatModel';

export const CHAT_PAGE = 120;
export interface ChatAnchor { seq: number; offset: number }

export function entrySeq(row: FeedEntry): number {
  return row.kind === 'item' ? row.item.seq : row.seq;
}

export function findQuote(entries: FeedEntry[], seq: number) {
  return entries.find(row => row.kind === 'item' && (row.item.seq === seq || row.mergedSeqs?.includes(seq)));
}

/** Anchor by projected sequence (older pages may be negative), never by distance from the live tail. */
export function chatWindow(entries: FeedEntry[], anchor?: ChatAnchor) {
  let first = Math.max(0, entries.length - CHAT_PAGE);
  if (anchor) {
    let left = 0, right = entries.length;
    while (left < right) {
      const mid = Math.floor((left + right) / 2);
      if (entrySeq(entries[mid]!) < anchor.seq) left = mid + 1;
      else right = mid;
    }
    first = Math.max(0, Math.min(left + anchor.offset, entries.length - 1));
  }
  // One page overlap keeps the reader's current rows mounted when paging in either direction.
  const rows = entries.slice(first, first + 2 * CHAT_PAGE);
  return { rows, older: first, newer: entries.length - first - rows.length };
}
