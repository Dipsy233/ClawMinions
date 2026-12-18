import { reduce, type Prices, type RawEvent, type RunView } from '@claw-view';

/** The PC only emits argsPreview for validated successful workspace writes. */
export function projectEvent(view: RunView, event: RawEvent, prices: Prices) {
  const data = event.data;
  const path = event.type === 'tool.complete' && /^(?:workspace\.)?(?:write|edit)$/.test(String(data?.name)) && typeof data?.argsPreview === 'string' ? data.argsPreview : undefined;
  const member = event.minionId ? view.members[event.minionId] : undefined;
  const before = member ? [...member.touchedFiles] : [];
  reduce(view, event, prices);
  const target = event.minionId ? view.members[event.minionId] : undefined;
  if (path && target) {
    // Undo the shared summary parser's colon truncation; preserve existing evidence.
    target.touchedFiles = [...new Set([...before, path])];
  }
}
