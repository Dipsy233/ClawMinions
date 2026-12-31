import type { JsonObject, ModelStreamDelta } from '../../../core/types/index.js';
import { isObject, ModelRequestError } from './shared.js';

export interface ProtocolSseAccumulator {
  /** Stop reading; finalize still checks the protocol's own completion criteria. */
  onData(data: string, eventName?: string): boolean;
  finalize(): JsonObject;
}

/** [DONE] ends transport for all codecs, but only Chat accepts it as proof of completion. */
export function decodeSseData(data: string): JsonObject | '[DONE]' | undefined {
  const trimmed = data.trim();
  if (!trimmed) return undefined;
  if (trimmed === '[DONE]') return trimmed;
  let chunk: unknown;
  try { chunk = JSON.parse(trimmed); } catch { throw new Error('Model stream returned invalid JSON'); }
  if (!isObject(chunk)) throw new Error('Model stream chunk must be an object');
  return chunk;
}

export function createStreamObserver(onFirstToken?: () => void, onDelta?: (delta: ModelStreamDelta) => void) {
  let sawToken = false;
  // A Chat tool-call ID starts TTFT even when there is no printable delta yet.
  function markToken(): void {
    if (sawToken) return;
    sawToken = true;
    onFirstToken?.();
  }
  function emit(kind: ModelStreamDelta['kind'], text: string): void {
    if (!text) return;
    markToken();
    onDelta?.({ kind, text });
  }
  return { markToken, emit };
}

export function prematureStreamEnd(expected: string): ModelRequestError {
  return new ModelRequestError(`Model stream ended before ${expected}`, undefined, true, 1,
    undefined, undefined, undefined, undefined, 'connection');
}
