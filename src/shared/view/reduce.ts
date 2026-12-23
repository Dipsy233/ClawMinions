import { type Prices, type RawEvent } from './raw-event.js';
import { type ConvItem, type ItemKind, type Phrase, type RunView } from './view-model.js';
import type { ReduceContext } from './reduce-context.js';
import { ensureMember } from './reduce-utils.js';
import { lifecycleHandlers } from './reduce-lifecycle.js';
import { modelHandlers, syncPricingView } from './reduce-model.js';
import { toolHandlers } from './reduce-tools.js';
import { orgHandlers } from './reduce-org.js';
import { updateThroughputClock } from './throughput.js';

export * from './reduce-utils.js';
export { syncPricingView } from './reduce-model.js';

const handlers: Record<string, (ctx: ReduceContext) => void> = {
  ...lifecycleHandlers,
  ...modelHandlers,
  ...toolHandlers,
  ...orgHandlers,
};

const MAX_CONVERSATION_ITEMS = 4000;
// Trim in chunks once over the cap to avoid shifting the entire history on every subsequent event.
const CONVERSATION_TRIM_CHUNK = 256;

export function reduce(v: RunView, e: RawEvent, prices: Prices = {}): void {
  syncPricingView(v, prices);
  const previousStatus = v.status;
  const previousAt = v.lastAt;
  const at = (e.timestamp && Date.parse(e.timestamp)) || Date.now();
  if (v.lastAt === 0) {
    v.startedAt = at;
    v.lastAt = at;
  } else {
    v.lastAt = Math.max(v.lastAt, at);
  }
  const relEnd = Math.max(0, at - v.startedAt);
  if (e.runId) v.runId = e.runId;

  const d = e.data ?? {};
  const id = e.minionId && e.minionId !== 'user' && e.minionId !== 'system' ? e.minionId : undefined;
  const m = id ? ensureMember(v, id, at) : undefined;
  if (m) {
    m.lastAt = at;
    if (e.model && !m.model) m.model = e.model;
  }

  const push = (
    kind: ItemKind,
    text: string,
    extra: Partial<Omit<ConvItem, 'seq' | 'at' | 'kind' | 'text'>> = {},
  ): ConvItem => {
    const item: ConvItem = { seq: v.seq++, at, kind, text, ...extra };
    v.items.push(item);
    if (v.items.length > MAX_CONVERSATION_ITEMS + CONVERSATION_TRIM_CHUNK) {
      v.items.splice(0, CONVERSATION_TRIM_CHUNK);
    }
    return item;
  };
  const findCallItem = (kind: ItemKind, callId: string | undefined): ConvItem | undefined => {
    if (!callId) return undefined;
    for (let i = v.items.length - 1; i >= 0; i--) {
      const it = v.items[i]!;
      if (it.kind === kind && it.from === id && it.callId === callId) return it;
    }
    return undefined;
  };
  const removeItem = (target: ConvItem): void => {
    const idx = v.items.lastIndexOf(target);
    if (idx >= 0) v.items.splice(idx, 1);
  };
  const latestNonEmptyLine = (text: string): string => {
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i]!.trim();
      if (t) return t.slice(0, 140);
    }
    return '';
  };
  const say = (kind: ItemKind, p: Phrase, extra: { from?: string; to?: string; subjectId?: string; detail?: string } = {}) =>
    push(kind, '', { ...extra, phrase: p });
  const recent = (k: string) => v.items.slice(-2).some(x => x.from === id && x.phrase?.k === k);

  const ctx: ReduceContext = { v, e, prices, at, relEnd, d, id, m, push, findCallItem, removeItem, latestNonEmptyLine, say, recent };
  handlers[e.type]?.(ctx);
  if (m && e.type !== 'model.delta' && !m.liveText) m.liveDraft = undefined;
  if (previousStatus !== v.status && v.status !== 'running') {
    for (const member of Object.values(v.members)) member.liveDraft = undefined;
  }
  updateThroughputClock(v, e.type, at, previousStatus, previousAt);
}
