import type { RawEvent, Prices } from './raw-event.js';
import type { ConvItem, ItemKind, Member, Phrase, RunView } from './view-model.js';

// Trim event and snapshot history in chunks to amortize array shifts.
const CONVERSATION_TRIM_CHUNK = 256;
export const CONVERSATION_WINDOW = 4000 + CONVERSATION_TRIM_CHUNK;

export function appendItem(v: RunView, item: ConvItem): void {
  v.items.push(item);
  if (v.items.length > CONVERSATION_WINDOW) v.items.splice(0, CONVERSATION_TRIM_CHUNK);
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
