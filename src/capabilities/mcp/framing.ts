import type { JsonRpcResponse } from './types.js';

const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_HEADER_BYTES = 8192;

/** A server can also send notifications and requests; neither completes a client request. */
export function isResponse(value: unknown): value is JsonRpcResponse & { id: number } {
  return value !== null && typeof value === 'object' && 'id' in value && typeof value.id === 'number'
    && ('result' in value || ('error' in value && value.error !== null && typeof value.error === 'object'));
}

/** NDJSON lines and Content-Length bodies can share one pipe. Never rescan old chunks. */
export class StdioFramer {
  private buffer = Buffer.alloc(0);
  private size = 0;
  private headerBytes = 0;
  private bodyBytes = 0;

  private append(bytes: Buffer): void {
    const needed = this.size + bytes.length;
    if (needed > (this.headerBytes ? MAX_HEADER_BYTES - this.headerBytes : MAX_FRAME_BYTES)) {
      throw new Error('MCP stdio frame too large');
    }
    if (needed > this.buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(MAX_FRAME_BYTES, Math.max(needed, this.buffer.length * 2, 4096)));
      this.buffer.copy(next, 0, 0, this.size);
      this.buffer = next;
    }
    bytes.copy(this.buffer, this.size);
    this.size = needed;
  }

  private take(): string {
    const text = this.buffer.toString('utf8', 0, this.size);
    this.size = 0;
    if (this.buffer.length > 64 * 1024) this.buffer = Buffer.alloc(0);
    return text;
  }

  push(chunk: Buffer, emit: (text: string) => void): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.bodyBytes && !this.headerBytes) {
        const end = Math.min(chunk.length, offset + this.bodyBytes - this.size);
        this.append(chunk.subarray(offset, end));
        offset = end;
        if (this.size < this.bodyBytes) return;
        this.bodyBytes = 0;
        emit(this.take());
        continue;
      }
      const nl = chunk.indexOf(0x0a, offset);
      this.append(chunk.subarray(offset, nl < 0 ? chunk.length : nl));
      if (nl < 0) return;
      offset = nl + 1;
      const lineBytes = this.size + 1;
      const line = this.take().trim();
      if (this.headerBytes) {
        this.headerBytes = line ? this.headerBytes + lineBytes : 0;
      } else if (/^Content-Length:/i.test(line)) {
        const bytes = Number(/^Content-Length:\s*(\d+)$/i.exec(line)?.[1]);
        if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > MAX_FRAME_BYTES || lineBytes > MAX_HEADER_BYTES) {
          throw new Error('Invalid MCP Content-Length');
        }
        this.bodyBytes = bytes;
        this.headerBytes = lineBytes;
      } else if (line) {
        emit(line);
      }
    }
  }
}

/** Parse one JSON-RPC response without waiting for an SSE connection to close. */
export async function readHttpResponse(res: Response, id: number): Promise<JsonRpcResponse | undefined> {
  if (!res.body) return;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sse: boolean | undefined = res.headers.get('content-type')?.toLowerCase().includes('text/event-stream') || undefined;
  let pending = '';
  let data: string[] = [];
  let eventBytes = 0;
  let skipLf = false;
  let responseBytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (!sse) responseBytes += value?.byteLength ?? 0;
      if (responseBytes > MAX_FRAME_BYTES) throw new Error('MCP JSON response too large');
      let text = decoder.decode(value, { stream: !done });
      if (sse === undefined) {
        // Some endpoints omit text/event-stream and start directly with data:.
        const prefix = (pending + text).trimStart();
        if (!done && prefix.length < 5 && 'data:'.startsWith(prefix)) {
          pending = prefix;
          continue;
        }
        sse = prefix.startsWith('data:');
        pending = '';
        text = prefix;
      }
      if (!sse) {
        pending += text;
        if (!done) continue;
        const msg: unknown = JSON.parse(pending);
        return isResponse(msg) && msg.id === id ? msg : undefined;
      }
      // Treat CRLF as one delimiter even when split across two reads.
      if (text) {
        if (skipLf && text.startsWith('\n')) text = text.slice(1);
        skipLf = text.endsWith('\r');
      }
      if (done) text += '\n\n';
      const lines = text.split(/\r\n|[\r\n]/);
      const tail = lines.pop()!;
      for (const fragment of lines) {
        const line = pending + fragment;
        pending = '';
        if (!line) {
          const payload = data.join('\n');
          data = [];
          eventBytes = 0;
          if (!payload.trim() || payload.trim() === '[DONE]') continue;
          const msg: unknown = JSON.parse(payload);
          if (isResponse(msg) && msg.id === id) return msg;
        } else if (line === 'data' || line.startsWith('data:')) {
          eventBytes += Buffer.byteLength(line) + 1;
          if (eventBytes > MAX_FRAME_BYTES) throw new Error('MCP SSE event too large');
          data.push(line.slice(5).replace(/^ /, ''));
        }
      }
      pending += tail;
      if (pending.length > MAX_FRAME_BYTES) throw new Error('MCP SSE line too large');
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
