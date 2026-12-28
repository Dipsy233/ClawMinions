import type { ModelProtocol } from '../../shared/model-protocol.js';
import type { JsonObject, ModelStreamDelta } from '../../core/types/index.js';
import { createProtocolSseAccumulator, emptyResponseError, redactSecrets, type ProtocolSseAccumulator } from './protocols/index.js';

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export async function responseText(response: Response, onChunk?: () => void): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      onChunk?.();
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ResponseTooLarge();
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class ResponseTooLarge extends Error {
  constructor() { super(`Model response exceeds ${MAX_RESPONSE_BYTES} byte limit`); }
}

/** Condense HTML error pages (e.g. CDN/gateway 524 pages) so error strings stay readable and cheap. */
export function summarizeErrorBody(text: string, secret?: string): string {
  const safe = redactSecrets(text, secret);
  if (!/<(?:!doctype|html|head|body)\b/i.test(safe)) return safe.slice(0, 2000);
  const titleMatch = safe.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1]!.replace(/\s+/g, ' ').trim() : '';
  const stripped = safe
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .trim();
  const combined = title && stripped && !stripped.toLowerCase().startsWith(title.toLowerCase())
    ? `${title} — ${stripped}`
    : (title || stripped);
  return combined.slice(0, 400);
}

/** Server-requested delay from retry-after-ms / retry-after (seconds or HTTP date). */
export function retryAfterMs(headers: Headers): number | undefined {
  const ms = Number.parseFloat(headers.get('retry-after-ms') ?? '');
  if (Number.isFinite(ms) && ms >= 0) return ms;
  const value = headers.get('retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

export function causeText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  const code = cause && typeof cause === 'object' && 'code' in cause ? ` (${String((cause as { code: unknown }).code)})` : '';
  return `${error.message}${code}`;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = (): void => { clearTimeout(timer); reject(signal!.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Both streamed and buffered providers use the same SSE field and event boundaries. */
function createSseFramer(acc: ProtocolSseAccumulator) {
  let partial = '';
  let afterCR = false;
  let eventName: string | undefined;
  let dataName: string | undefined;
  const data: string[] = [];
  const dispatch = (name?: string): boolean => {
    if (!data.length) return false;
    const payload = data.join('\n');
    data.length = 0;
    return acc.onData(payload, name);
  };
  const line = (value: string): boolean => {
    if (!value) {
      const done = dispatch(eventName);
      eventName = undefined;
      return done;
    }
    if (value.startsWith('event:')) { eventName = value.slice(6).trim(); return false; }
    if (value !== 'data' && !value.startsWith('data:')) return false;
    const field = value.slice(value[5] === ' ' ? 6 : 5);
    // Some providers omit blank lines. Adjacent `} {` cannot continue a JSON value;
    // keep these frames separate without parsing every streaming delta twice.
    if (data.at(-1)?.trimEnd().endsWith('}') && /^\s*(?:\{|\[DONE\])/.test(field) && dispatch(dataName)) return true;
    data.push(field);
    dataName = eventName;
    return field.trim() === '[DONE]' && dispatch(eventName);
  };
  return (text: string, eof = false): boolean => {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (afterCR) {
        afterCR = false;
        if (char === '\n') { start = i + 1; continue; }
      }
      if (char !== '\r' && char !== '\n') continue;
      afterCR = char === '\r';
      if (line(partial + text.slice(start, i))) return true;
      partial = '';
      start = i + 1;
    }
    partial += text.slice(start);
    return eof && ((!!partial && line(partial)) || dispatch(eventName));
  };
}

export function assembleSseText(text: string, protocol: ModelProtocol, secret?: string): JsonObject {
  const acc = createProtocolSseAccumulator(protocol, secret);
  createSseFramer(acc)(text.replace(/^\uFEFF/, ''), true);
  return acc.finalize();
}

export async function readSseResponse(
  response: Response,
  protocol: ModelProtocol,
  onChunk?: () => void,
  secret?: string,
  onFirstToken?: () => void,
  onDelta?: (delta: ModelStreamDelta) => void,
): Promise<JsonObject> {
  if (!response.body) throw emptyResponseError(1);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const acc = createProtocolSseAccumulator(protocol, secret, onFirstToken, onDelta);
  const feed = createSseFramer(acc);
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) { feed(decoder.decode(), true); break; }
      onChunk?.();
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new ResponseTooLarge();
      if (feed(decoder.decode(item.value, { stream: true }))) break;
    }
  } finally {
    // Stop the body on terminal frames and parser errors as well as normal EOF.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return acc.finalize();
}
