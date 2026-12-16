import type { JsonObject, ModelStreamDelta, RuntimeEvent } from '../../core/types/index.js';

/** Shared streaming lifecycle and throttling for normal and compact model requests. */
export function createModelStream(emit: (event: RuntimeEvent) => void, model: string, data: JsonObject) {
  emit({ type: 'model.start', model, ephemeral: true, data });
  let pendingKind: ModelStreamDelta['kind'] | null = null;
  let pendingBuf = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (!pendingKind || !pendingBuf) return;
    emit({ type: 'model.delta', model, ephemeral: true, data: { ...data, kind: pendingKind, delta: pendingBuf } });
    pendingBuf = '';
  };
  const onDelta = (delta: ModelStreamDelta): void => {
    if (!delta.text) return;
    if (pendingKind && pendingKind !== delta.kind) flush();
    const first = pendingKind === null;
    pendingKind = delta.kind;
    pendingBuf += delta.text;
    if (first || pendingBuf.length >= 240) flush();
    else if (timer === null) timer = setTimeout(flush, 75);
  };
  return { onDelta, flush };
}
