import { SUPPORTED_IMAGE_MIMES } from '@claw-web/lib/imageResize';
import type {
  AttachmentRef,
  Credentials,
  LanEvent,
  LanFrame,
  LanMethod,
  LanRunSnapshot,
  LanRunsMeta,
  LanSnapshot,
} from '../../types/lan';

export class LanError extends Error {
  constructor(message: string, public readonly code = 'NETWORK', public readonly uncertain = false) { super(message); this.name = 'LanError'; }
}
export function normalizeAddress(input: string): string {
  const text = input.trim();
  if (!text) throw new LanError('请输入 PC 地址', 'ADDRESS');
  let url: URL;
  try { url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `http://${text}`); }
  catch { throw new LanError('PC 地址格式不正确', 'ADDRESS'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) throw new LanError('地址只能包含 http(s)、主机和端口', 'ADDRESS');
  return url.origin;
}

export function parsePairingQueryParams(
  search: string,
  origin: string,
  fallbackAddress: string,
): { address: string; code: string; fromQr: boolean } {
  const cleanFallback = fallbackAddress.replace(/^https?:\/\//i, '');
  if (!search) {
    return { address: cleanFallback, code: '', fromQr: false };
  }
  try {
    const params = new URLSearchParams(search);
    const rawPair = (params.get('pair') ?? params.get('code') ?? '').replace(/\D/g, '').slice(0, 4);
    const rawHost = (params.get('host') ?? params.get('address') ?? params.get('addr') ?? '').trim();
    let resolvedAddr = cleanFallback;
    if (rawHost) {
      resolvedAddr = rawHost.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    } else if (rawPair && origin && /^https?:\/\//i.test(origin)) {
      resolvedAddr = origin.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    }
    return {
      address: resolvedAddr,
      code: rawPair,
      fromQr: Boolean(rawPair || rawHost),
    };
  } catch {
    return { address: cleanFallback, code: '', fromQr: false };
  }
}
const STORAGE_KEY = 'clawminions.lan.credentials.v1';
const LAST_ADDRESS_KEY = 'clawminions.lan.lastAddress.v1';
export function loadLastAddress(storage?: Pick<Storage, 'getItem'>): string {
  try {
    const target = storage ?? globalThis.localStorage;
    const raw = target?.getItem(LAST_ADDRESS_KEY) || '';
    return raw ? normalizeAddress(raw) : '';
  } catch { return ''; }
}
export function saveLastAddress(address: string | null, storage?: Pick<Storage, 'setItem' | 'removeItem'>): void {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return;
    if (address?.trim()) target.setItem(LAST_ADDRESS_KEY, normalizeAddress(address));
    else target.removeItem(LAST_ADDRESS_KEY);
  } catch { /* ignore storage errors */ }
}
export function loadCredentials(storage?: Pick<Storage, 'getItem' | 'removeItem'>): Credentials | null {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return null;
    const value = JSON.parse(target.getItem(STORAGE_KEY) || 'null');
    if (value && typeof value.token === 'string' && value.token.length > 0 && typeof value.address === 'string' && (value.clientId === undefined || typeof value.clientId === 'string')) {
      return { address: normalizeAddress(value.address), token: value.token, ...(typeof value.clientId === 'string' ? { clientId: value.clientId } : {}) };
    }
  } catch { /* Invalid or unavailable storage must not prevent pairing. */ }
  return null;
}
export function saveCredentials(value: Credentials | null, storage?: Pick<Storage, 'setItem' | 'removeItem'>): void {
  try {
    const target = storage ?? globalThis.localStorage;
    if (!target) return;
    if (value) target.setItem(STORAGE_KEY, JSON.stringify({ address: normalizeAddress(value.address), token: value.token, ...(value.clientId ? { clientId: value.clientId } : {}) }));
    else target.removeItem(STORAGE_KEY);
  } catch { /* Private mode may only allow credentials for this app lifetime. */ }
}

export interface OpenRunStreamOptions {
  runId?: string | null;
  sessionKey?: string | null;
  since?: number;
  signal: AbortSignal;
  onFrame: (frame: LanFrame, sequence?: number) => void;
  onSynced?: (info: { sequence: number; runId?: string | null; sessionKey?: string | null }) => void;
  onResyncRequired?: (info: { sequence: number; runId?: string | null; sessionKey?: string | null }) => void;
}
export class LanTransport {
  constructor(readonly credentials: Credentials, private readonly fetcher: typeof fetch = fetch, private readonly timeoutMs = 15000) {}
  private async request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(abort, this.timeoutMs);
    try {
      const response = await this.fetcher.call(globalThis, `${this.credentials.address}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${this.credentials.token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
      });
      const payload = await response.json();
      if (!response.ok || payload.error) {
        const error = payload.error;
        throw new LanError(typeof error === 'string' ? error : error?.message || `PC 返回 ${response.status}`, response.status === 401 ? 'UNAUTHORIZED' : error?.code || `HTTP_${response.status}`);
      }
      return payload as T;
    } catch (error) {
      if (error instanceof LanError) throw error;
      throw new LanError(controller.signal.aborted ? '连接超时或已取消，请检查 PC 连接' : '无法连接 PC，请检查局域网和服务状态', 'NETWORK', body !== undefined);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }

  snapshot(signal?: AbortSignal) { return this.request<LanSnapshot>('/v1/snapshot', undefined, signal); }

  runsMeta(signal?: AbortSignal, workspaceKey?: string) {
    const trimmed = workspaceKey?.trim();
    const qs = trimmed ? `?workspaceKey=${encodeURIComponent(trimmed)}` : '';
    return this.request<LanRunsMeta>(`/v1/runs${qs}`, undefined, signal);
  }

  runSnapshot(sessionKeyOrRunId: string, signal?: AbortSignal) {
    return this.request<LanRunSnapshot>(`/v1/runs/${encodeURIComponent(sessionKeyOrRunId)}/snapshot`, undefined, signal);
  }

  async uploadAttachment(
    bytes: Uint8Array,
    options: { mime: string; name?: string; workspaceKey?: string; sessionKey?: string; signal?: AbortSignal },
  ): Promise<AttachmentRef> {
    if (!SUPPORTED_IMAGE_MIMES.has(options.mime)) throw new LanError('仅支持上传 PNG、JPEG、GIF 或 WebP 图片', 'INPUT');
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    if (options.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, Math.max(this.timeoutMs, 45000));
    try {
      const qs = new URLSearchParams();
      if (options.workspaceKey?.trim()) qs.set('workspaceKey', options.workspaceKey.trim());
      if (options.sessionKey?.trim()) qs.set('sessionKey', options.sessionKey.trim());
      if (options.name?.trim()) qs.set('name', options.name.trim());
      const query = qs.toString();
      const response = await this.fetcher.call(
        globalThis,
        `${this.credentials.address}/v1/attachments${query ? `?${query}` : ''}`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.credentials.token}`,
            'Content-Type': options.mime || 'application/octet-stream',
            ...(options.name?.trim() ? { 'X-Attachment-Name': encodeURIComponent(options.name.trim()) } : {}),
            ...(options.workspaceKey?.trim() ? { 'X-Attachment-Workspace-Key': options.workspaceKey.trim() } : {}),
          },
          body: bytes as unknown as BodyInit,
          signal: controller.signal,
        },
      );
      const payload = await response.json();
      if (!response.ok || payload?.error || !payload?.attachment) {
        const error = payload?.error;
        throw new LanError(
          typeof error === 'string' ? error : error?.message || `图片上传失败 (${response.status})`,
          response.status === 401 ? 'UNAUTHORIZED' : error?.code || `HTTP_${response.status}`,
        );
      }
      return payload.attachment as AttachmentRef;
    } catch (error) {
      if (error instanceof LanError) throw error;
      throw new LanError(
        controller.signal.aborted ? '图片上传超时或已取消' : '图片上传失败，请检查局域网连接',
        'NETWORK',
      );
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
    }
  }

  async fetchAttachmentBlob(
    ref: AttachmentRef,
    options?: { workspaceKey?: string; sessionKey?: string; signal?: AbortSignal },
  ): Promise<Blob> {
    if (ref.kind === 'workspace' && !ref.sha256) throw new LanError('缺少原附件版本，无法预览', 'INPUT');
    const controller = new AbortController();
    const abort = () => controller.abort();
    options?.signal?.addEventListener('abort', abort, { once: true });
    if (options?.signal?.aborted) controller.abort();
    const timer = setTimeout(abort, Math.max(this.timeoutMs, 30000));
    try {
      const normalizedId = ref.kind === 'staged' ? ref.uri.replace(/^attachment:\/\//, '') : ref.uri;
      const qs = new URLSearchParams();
      if (ref.sha256) qs.set('sha256', ref.sha256);
      if (options?.workspaceKey?.trim()) qs.set('workspaceKey', options.workspaceKey.trim());
      if (options?.sessionKey?.trim()) qs.set('sessionKey', options.sessionKey.trim());
      const query = qs.toString();
      const response = await this.fetcher.call(
        globalThis,
        `${this.credentials.address}/v1/attachments/${encodeURIComponent(normalizedId)}${query ? `?${query}` : ''}`,
        {
          method: 'GET',
          cache: 'no-store',
          headers: {
            Authorization: `Bearer ${this.credentials.token}`,
          },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        throw new LanError(
          `加载附件失败 (${response.status})`,
          response.status === 401 ? 'UNAUTHORIZED' : `HTTP_${response.status}`,
        );
      }
      return await response.blob();
    } catch (error) {
      if (error instanceof LanError) throw error;
      throw new LanError(
        controller.signal.aborted ? '附件加载超时或已取消' : '无法加载附件，请检查局域网连接',
        'NETWORK',
      );
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', abort);
    }
  }

  async rpc<T>(method: LanMethod, params: Record<string, unknown> = {}, expectedRunId?: string): Promise<T> {
    const id = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    // Stateless per-sessionKey / per-runId / startGoal / global RPCs omit expectedRunId to avoid 409 focus conflicts.
    const stateless =
      expectedRunId === undefined
      || (typeof params.sessionKey === 'string' && params.sessionKey.trim().length > 0)
      || (typeof params.runId === 'string' && params.runId.trim().length > 0)
      || method === 'startGoal';
    const result = await this.request<{ id: string; result: T }>('/v1/rpc', {
      id,
      method,
      params,
      ...(stateless ? {} : { expectedRunId }),
    });
    if (result.id !== id) throw new LanError('PC 响应请求标识不匹配', 'PROTOCOL', true);
    return result.result;
  }
  async stream(sequence: number, signal: AbortSignal, onEvent: (event: LanEvent | LanSnapshot) => void, onSynced?: (sequence: number) => void): Promise<void> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) controller.abort();
    let timer = setTimeout(abort, this.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await this.fetcher.call(globalThis, `${this.credentials.address}/v1/events`, { headers: { Authorization: `Bearer ${this.credentials.token}`, 'Last-Event-ID': String(sequence), Accept: 'text/event-stream' }, signal: controller.signal });
      if (!response.ok) throw new LanError(`实时连接失败 (${response.status})`, response.status === 401 ? 'UNAUTHORIZED' : 'NETWORK');
      if (!response.body) throw new LanError('PC 未提供实时数据流', 'PROTOCOL');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      clearTimeout(timer); timer = setTimeout(abort, 45000);
      for (;;) {
        const { value, done } = await reader.read();
        clearTimeout(timer); timer = setTimeout(abort, 45000);
        if (done) throw new LanError('PC 实时连接已断开');
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024) throw new LanError('实时消息超出大小限制', 'PROTOCOL');
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
          const lines = block.split(/\r?\n/);
          const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
          if (event === 'synced') {
            const synced = JSON.parse(data);
            if (!Number.isSafeInteger(synced?.sequence) || synced.sequence < 0) throw new LanError('实时同步标记格式错误', 'PROTOCOL');
            onSynced?.(synced.sequence);
          } else if (event === 'frame' || event === 'snapshot' || !event) onEvent(JSON.parse(data));
        }
      }
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
  }

  async openStream(options: OpenRunStreamOptions): Promise<void> {
    const { runId, sessionKey, since, signal, onFrame, onSynced, onResyncRequired } = options;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) controller.abort();
    let timer = setTimeout(abort, this.timeoutMs);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const qs = new URLSearchParams();
      if (sessionKey && sessionKey.trim()) {
        qs.set('sessionKey', sessionKey.trim());
      } else if (runId && runId.trim()) {
        qs.set('runId', runId.trim());
      }
      if (typeof since === 'number' && Number.isSafeInteger(since) && since >= 0) qs.set('since', String(since));
      const query = qs.toString();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.credentials.token}`,
        Accept: 'text/event-stream',
      };
      if (typeof since === 'number' && Number.isSafeInteger(since) && since >= 0) {
        headers['Last-Event-ID'] = String(since);
      }
      const response = await this.fetcher.call(
        globalThis,
        `${this.credentials.address}/v1/stream${query ? `?${query}` : ''}`,
        { headers, signal: controller.signal },
      );
      if (!response.ok) throw new LanError(`实时连接失败 (${response.status})`, response.status === 401 ? 'UNAUTHORIZED' : 'NETWORK');
      if (!response.body) throw new LanError('PC 未提供实时数据流', 'PROTOCOL');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      clearTimeout(timer); timer = setTimeout(abort, 45000);
      for (;;) {
        const { value, done } = await reader.read();
        clearTimeout(timer); timer = setTimeout(abort, 45000);
        if (done) throw new LanError('PC 实时连接已断开');
        buffer += decoder.decode(value, { stream: true });
        if (buffer.length > 8 * 1024 * 1024) throw new LanError('实时消息超出大小限制', 'PROTOCOL');
        let match: RegExpExecArray | null;
        while ((match = /\r?\n\r?\n/.exec(buffer))) {
          const block = buffer.slice(0, match.index); buffer = buffer.slice(match.index + match[0].length);
          const lines = block.split(/\r?\n/);
          const data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
          if (!data) continue;
          const event = lines.find(line => line.startsWith('event:'))?.slice(6).trim();
          if (event === 'synced') {
            const synced = JSON.parse(data);
            if (!Number.isSafeInteger(synced?.sequence) || synced.sequence < 0) throw new LanError('实时同步标记格式错误', 'PROTOCOL');
            onSynced?.({
              sequence: synced.sequence,
              runId: synced.runId ?? null,
              sessionKey: synced.sessionKey ?? null,
            });
          } else if (event === 'resync_required') {
            const info = JSON.parse(data);
            if (!Number.isSafeInteger(info?.sequence) || info.sequence < 0) throw new LanError('实时重同步标记格式错误', 'PROTOCOL');
            onResyncRequired?.({
              sequence: info.sequence,
              runId: info.runId ?? null,
              sessionKey: info.sessionKey ?? null,
            });
          } else if (event === 'frame' || !event) {
            const parsed = JSON.parse(data);
            const unwrapped = parsed && typeof parsed === 'object' && 'frame' in parsed ? parsed.frame : parsed;
            const seq = parsed && typeof parsed === 'object' && typeof parsed.sequence === 'number' ? parsed.sequence : undefined;
            if (!unwrapped || typeof unwrapped !== 'object' || typeof unwrapped.type !== 'string') {
              throw new LanError('PC 会话事件格式错误', 'PROTOCOL');
            }
            onFrame(unwrapped as LanFrame, seq);
          }
        }
      }
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
  }
}

export function fetchRunsMeta(
  address: string,
  token: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
  workspaceKey?: string,
): Promise<LanRunsMeta> {
  return new LanTransport({ address: normalizeAddress(address), token }, fetcher).runsMeta(signal, workspaceKey);
}

export function fetchRunSnapshot(
  address: string,
  token: string,
  sessionKeyOrRunId: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<LanRunSnapshot> {
  return new LanTransport({ address: normalizeAddress(address), token }, fetcher).runSnapshot(sessionKeyOrRunId, signal);
}

export function openRunStream(
  address: string,
  token: string,
  options: OpenRunStreamOptions,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  return new LanTransport({ address: normalizeAddress(address), token }, fetcher).openStream(options);
}
export async function pairDevice(addressInput: string, code: string, clientName = 'Android', fetcher: typeof fetch = fetch): Promise<Credentials> {
  const address = normalizeAddress(addressInput);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetcher.call(globalThis, `${address}/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: code.trim(), clientName }), signal: controller.signal });
    const value = await response.json();
    if (!response.ok || typeof value.token !== 'string') throw new LanError(value.error?.message || '配对失败，请检查 PC 上显示的配对码', response.status === 401 ? 'UNAUTHORIZED' : 'PAIR');
    return { address, token: value.token, clientId: value.clientId };
  } catch (error) { if (error instanceof LanError) throw error; throw new LanError('无法配对，请检查 PC 地址与局域网'); }
  finally { clearTimeout(timer); }
}
