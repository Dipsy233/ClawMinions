import type { RawEvent, Prices } from './raw-event.js';
import type { ConvItem, ItemKind, Member, Phrase, RunView } from '../model/view-model.js';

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
