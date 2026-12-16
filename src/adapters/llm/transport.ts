import type { JsonObject, ModelProtocol, ModelStreamDelta } from '../../core/types/index.js';
import { createProtocolSseAccumulator, redactSecrets } from './protocols/index.js';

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

export function assembleSseText(text: string, protocol: ModelProtocol, secret?: string): JsonObject {
  const acc = createProtocolSseAccumulator(protocol, secret);
  let eventName: string | undefined;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (!line) { eventName = undefined; continue; }
    if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
    if (!line.startsWith('data:')) continue;
    if (acc.onData(line.slice(5), eventName)) break;
  }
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
  if (!response.body) throw new Error('Model stream ended without data');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const acc = createProtocolSseAccumulator(protocol, secret, onFirstToken, onDelta);
  let size = 0;
  let buffer = '';
  let eventName: string | undefined;
  let done = false;
  try {
    while (!done) {
      const item = await reader.read();
      if (item.done) break;
      onChunk?.();
      size += item.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ResponseTooLarge();
      }
      buffer += decoder.decode(item.value, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).replace(/\r$/, '');
        buffer = buffer.slice(nl + 1);
        if (!line) { eventName = undefined; continue; }
        if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
        if (!line.startsWith('data:')) continue;
        if (acc.onData(line.slice(5), eventName)) { done = true; break; }
      }
    }
    buffer += decoder.decode();
    const tail = buffer.replace(/\r$/, '');
    if (!done && tail.startsWith('data:')) done = acc.onData(tail.slice(5), eventName);
  } finally {
    // Stop the body on terminal frames and parser errors as well as normal EOF.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return acc.finalize();
}
