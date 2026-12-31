import { type RawEvent } from './raw-event.js';
import { isChatRow } from './reduce-context.js';
import { reduce } from './reduce.js';
import { attachmentBody, sameAttachments } from './reduce-utils.js';
import { type ConvItem, initialView, type RunView } from './view-model.js';

/** The cursor belongs to the ledger, not the filtered room or the live subscription. */
export function historyBeforeSeq(view: RunView): number | undefined {
  const before = view.history?.beforeSeq;
  return before && before > 1 ? before : undefined;
}

// A page can split a goal and its delivery, an answer and its resume, or a
// legacy delivery and its ID-less user.message mirror. Never merge two sends.
function splitMirror(older: ConvItem, newer: ConvItem): boolean {
  if (older.kind !== newer.kind || older.from !== newer.from || older.to !== newer.to) return false;
  const goal = older.pendingGoal && newer.mirrorSeq !== newer.sourceSeq;
  const mirror = newer.mirrorSeq && newer.mirrorSeq === newer.sourceSeq && !newer.messageId
    && older.mirrorSeq !== older.sourceSeq;
  return !!(goal || mirror) && attachmentBody(older.text, newer.attachments) === attachmentBody(newer.text, older.attachments)
    && (!older.attachments?.length || !newer.attachments?.length || sameAttachments(older.attachments, newer.attachments));
}

/**
 * Project a page in isolation: old questions, deliveries, etc. must never alter
 * live status, totals, membership, unread counters or the next live row key.
 */
export function prependChatHistory(
  view: RunView,
  page: { events: readonly RawEvent[]; hasMore: boolean },
  beforeSeq: number,
): boolean {
  if (historyBeforeSeq(view) !== beforeSeq || (page.hasMore && !page.events.length)) return false;
  const older = initialView();
  let previous = 0;
  for (const event of page.events) {
    const seq = event.seq;
    if (!seq || !Number.isSafeInteger(seq) || seq <= previous || seq >= beforeSeq
      || (event.runId && view.runId && event.runId !== view.runId)) return false;
    previous = seq;
    reduce(older, event);
  }

  const byMessage = new Map<string, ConvItem>();
  const bySource = new Map<number, ConvItem>();
  for (const item of view.items) {
    if (!isChatRow(item)) continue;
    if (item.messageId) byMessage.set(item.messageId, item);
    if (item.sourceSeq) bySource.set(item.sourceSeq, item);
    if (item.mirrorSeq) bySource.set(item.mirrorSeq, item);
  }
  const first = view.items.find(isChatRow);
  const prefix: ConvItem[] = [];
  const placeholders = new Set<ConvItem>();
  for (const row of older.items) {
    if (!isChatRow(row) || !row.sourceSeq) continue;
    const matched = bySource.get(row.sourceSeq) ?? (row.messageId ? byMessage.get(row.messageId) : undefined)
      ?? (first && row === older.items.at(-1) && splitMirror(row, first) ? first : undefined);
    if (!matched?.sourceSeq) {
      // State-only replies have no ledger position. Replace the placeholder at the
      // tail once its actual event is found; preserve any snapshot-only attachment.
      if (matched) {
        placeholders.add(matched);
        if (!row.attachments?.length && matched.attachments?.length) {
          row.attachments = matched.attachments;
          row.text = attachmentBody(row.text, row.attachments);
        }
      }
      prefix.push(row);
      continue;
    }
    if (row.pendingGoal) {
      matched.mirrorSeq = row.sourceSeq;
    } else {
      matched.messageId ??= row.messageId;
      matched.sourceSeq = row.sourceSeq;
      matched.mirrorSeq ??= row.mirrorSeq;
    }
    if (!matched.attachments?.length && row.attachments?.length) {
      matched.attachments = row.attachments;
      matched.text = attachmentBody(matched.text, row.attachments);
    }
  }
  let key = Math.min(view.items[0]?.seq ?? 0, 0) - prefix.length;
  for (const item of prefix) item.seq = key++;
  const pinned = view.history?.pinnedChat ?? 0;
  let pinnedChat = pinned + prefix.length;
  const tail = !placeholders.size ? view.items : view.items.filter((item, index) => {
    if (!placeholders.has(item)) return true;
    if (index < pinned) pinnedChat--;
    return false;
  });
  view.items = prefix.concat(tail);
  view.history = {
    beforeSeq: page.hasMore ? page.events[0]!.seq! : 1,
    pinnedChat,
  };
  return true;
}
