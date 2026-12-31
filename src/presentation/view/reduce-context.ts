import type { RawEvent, Prices } from './raw-event.js';
import type { AttachmentView, ConvItem, ItemKind, Member, Phrase, RunView } from './view-model.js';
import { attachmentBody } from './reduce-utils.js';

// Trim event and snapshot history in chunks to amortize array shifts.
const CONVERSATION_TRIM_CHUNK = 256;
export const CONVERSATION_WINDOW = 4000 + CONVERSATION_TRIM_CHUNK;

export function isChatRow(item: ConvItem): boolean {
  return item.kind === 'msg' || item.kind === 'user' || item.kind === 'ask' || item.kind === 'notify';
}

export function appendItem(v: RunView, item: ConvItem): void {
  v.items.push(item);
  const history = v.history;
  const pinned = history?.pinnedChat ?? 0;
  if (v.items.length <= pinned + CONVERSATION_WINDOW) return;
  if (history?.pinnedChat !== undefined) {
    // An explicit scrollback must stay contiguous with the tail. Keep only chat in
    // the old prefix; traces, private drafts and tool output still age out in chunks.
    const chat = v.items.splice(pinned, CONVERSATION_TRIM_CHUNK).filter(isChatRow);
    v.items.splice(pinned, 0, ...chat);
    history.pinnedChat += chat.length;
    return;
  }
  const removed = v.items.splice(0, CONVERSATION_TRIM_CHUNK);
  if (history) {
    for (const row of removed) {
      if (row.sourceSeq) history.beforeSeq = Math.max(history.beforeSeq, row.sourceSeq + 1);
    }
  }
}

/** New row and array identities invalidate both card and room-filter caches. Snapshots can batch updates. */
export function backfillAttachments(
  v: RunView, item: ConvItem, attachments: AttachmentView[], batch?: Map<number, ConvItem>,
): ConvItem {
  if (!attachments.length || item.attachments?.length) return item;
  const updated = { ...item, text: attachmentBody(item.text, attachments), attachments };
  if (batch) batch.set(item.seq, updated);
  else v.items = v.items.map(row => row === item ? updated : row);
  return updated;
}

export interface ReduceContext {
  v: RunView;
  e: RawEvent;
  prices: Prices;
  at: number;
  relEnd: number;
  d: Record<string, unknown>;
  id?: string;
  m?: Member;
  push(
    kind: ItemKind,
    text: string,
    extra?: Partial<Omit<ConvItem, 'seq' | 'at' | 'kind' | 'text'>>,
  ): ConvItem;
  findCallItem(kind: ItemKind, callId: string | undefined): ConvItem | undefined;
  removeItem(target: ConvItem): void;
  latestNonEmptyLine(text: string): string;
  say(kind: ItemKind, p: Phrase, extra?: { from?: string; to?: string; subjectId?: string; detail?: string }): ConvItem;
  recent(k: string): boolean;
}
