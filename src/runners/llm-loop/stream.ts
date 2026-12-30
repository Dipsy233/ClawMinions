import type { JsonObject, ModelRetryInfo, ModelStreamDelta, RuntimeEvent } from '../../core/types/index.js';

/** Shared streaming lifecycle and throttling for normal and compact model requests. */
export function createModelStream(
  emit: (event: RuntimeEvent) => void,
  model: string,
  data: JsonObject,
  options: { emitStart?: boolean } = {},
) {
  let started = false;
  const emitStart = (): void => {
    started = true;
    emit({ type: 'model.start', model, ephemeral: true, data });
  };
  if (options.emitStart !== false) emitStart();
  let pendingKind: ModelStreamDelta['kind'] | null = null;
  let pendingBuf = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = (): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    if (!pendingKind || !pendingBuf) return;
    emit({ type: 'model.delta', model, ephemeral: true, data: { ...data, kind: pendingKind, delta: pendingBuf } });
    pendingBuf = '';
  };
  const onRetry = (info: ModelRetryInfo): void => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    pendingKind = null;
    pendingBuf = '';
    const retryData: JsonObject = { ...info };
    if (data.requestId !== undefined) retryData.requestId = data.requestId;
    if (data.purpose !== undefined) retryData.purpose = data.purpose;
    emit({ type: 'model.retry', model, data: retryData });
  };
  const onQueued = (info: { position: number; active: number; limit: number }): void => {
    emit({ type: 'model.queued', model, ephemeral: true, data: { ...data, ...info } });
  };
  const onAcquired = (): void => {
    emitStart();
  };
  const onDelta = (delta: ModelStreamDelta): void => {
    if (!started) emitStart();
    if (!delta.text) return;
    if (pendingKind && pendingKind !== delta.kind) flush();
    const first = pendingKind === null;
    pendingKind = delta.kind;
    pendingBuf += delta.text;
    if (first || pendingBuf.length >= 240) flush();
    else if (timer === null) timer = setTimeout(flush, 75);
  };
  return { onDelta, onQueued, onAcquired, onRetry, flush };
}
