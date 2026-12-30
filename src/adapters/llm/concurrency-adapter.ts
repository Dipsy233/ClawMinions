import type { ModelAdapter, ModelRequest, ModelResponse } from '../../core/types/index.js';
import { RequestConcurrencyQueue } from './request-queue.js';
import { sleep } from './transport.js';

/** Nested queue owners defer the pre-dispatch hook to the innermost slot. */
export const handlesDispatch = Symbol('handlesDispatch');

// Only cooperating adapters expose a safe boundary between attempts. Keep this
// hook off the public ModelRequest and out of opaque plugin calls.
const retryWait = Symbol('retryWait');
type DispatchRequest = ModelRequest & { [retryWait]?: (ms: number) => Promise<void> };

export function waitForRetry(request: DispatchRequest, ms: number): Promise<void> {
  return request[retryWait]?.(ms) ?? sleep(ms, request.signal);
}

const DEFAULT_COOLDOWN_MAX_MS = 30_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 1_500;

function normalizeInt(value: number | undefined, fallback: number, name: string, min: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return value;
}

/**
 * Per-provider shared cooldown gate for HTTP 429 / rate_limit responses.
 * When any request hits a rate limit on a provider key, concurrent requests to the same
 * provider pause until the cooldown expires instead of stampeding the upstream endpoint.
 */
export class ProviderCooldownGate {
  private readonly cooldownUntil = new Map<string, number>();
  private readonly maxCooldownMs: number;

  constructor(maxCooldownMs = DEFAULT_COOLDOWN_MAX_MS) {
    this.maxCooldownMs = normalizeInt(maxCooldownMs, DEFAULT_COOLDOWN_MAX_MS, 'cooldownMaxMs', 1);
  }

  record(providerKey: string, delayMs: number): void {
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;
    const bounded = Math.min(Math.ceil(delayMs), this.maxCooldownMs);
    const until = Date.now() + bounded;
    const prev = this.cooldownUntil.get(providerKey) ?? 0;
    if (until > prev) this.cooldownUntil.set(providerKey, until);
  }

  remainingMs(providerKey: string): number {
    const until = this.cooldownUntil.get(providerKey);
    if (until === undefined) return 0;
    const remaining = until - Date.now();
    if (remaining <= 0) {
      this.cooldownUntil.delete(providerKey);
      return 0;
    }
    return remaining;
  }

  async wait(providerKey: string, signal?: AbortSignal): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const remaining = this.remainingMs(providerKey);
      if (remaining <= 0) return;
      await sleep(remaining, signal);
    }
  }

  clear(providerKey?: string): void {
    if (providerKey === undefined) this.cooldownUntil.clear();
    else this.cooldownUntil.delete(providerKey);
  }
}

export interface ConcurrencyModelAdapterOptions {
  /** Global max concurrently in-flight model requests (FIFO queue). Default 0 (unlimited). */
  maxConcurrent?: number;
  /** Upper bound for shared per-provider 429 cooldown wait. Default 30000 ms. */
  cooldownMaxMs?: number;
  /** Fallback cooldown duration when a 429 error omits Retry-After. Default 1500 ms. */
  defaultRateLimitCooldownMs?: number;
  /** Maps a model alias to a shared upstream provider key (e.g. protocol + baseUrl). Defaults to alias itself. */
  resolveProviderKey?: (model: string) => string;
  /** Optional externally managed queue to share across wrapper instances. */
  queue?: RequestConcurrencyQueue;
  /** Optional externally managed cooldown gate to share across wrapper instances. */
  cooldown?: ProviderCooldownGate;
}

/**
 * Composable ModelAdapter decorator that enforces a global FIFO request concurrency limit
 * and per-provider 429 cooldown gating across any inner adapter (built-in or plugin-provided).
 */
export class ConcurrencyModelAdapter implements ModelAdapter {
  readonly [handlesDispatch] = true;
  private inner: ModelAdapter;
  private readonly queue: RequestConcurrencyQueue;
  private readonly cooldown: ProviderCooldownGate;
  private readonly defaultRateLimitCooldownMs: number;
  private resolveProviderKey: (model: string) => string;

  constructor(inner: ModelAdapter, options: ConcurrencyModelAdapterOptions = {}) {
    this.inner = inner;
    this.queue = options.queue ?? new RequestConcurrencyQueue(normalizeInt(options.maxConcurrent, 0, 'maxConcurrent', 0));
    this.cooldown = options.cooldown ?? new ProviderCooldownGate(options.cooldownMaxMs);
    this.defaultRateLimitCooldownMs = normalizeInt(
      options.defaultRateLimitCooldownMs,
      DEFAULT_RATE_LIMIT_COOLDOWN_MS,
      'defaultRateLimitCooldownMs',
      1,
    );
    this.resolveProviderKey = options.resolveProviderKey ?? (model => model);
  }

  setInner(inner: ModelAdapter): void {
    this.inner = inner;
  }

  setMaxConcurrent(limit: number): void {
    this.queue.setLimit(normalizeInt(limit, 0, 'maxConcurrent', 0));
  }

  setProviderKeyResolver(resolver: (model: string) => string): void {
    this.resolveProviderKey = resolver;
  }

  getQueue(): RequestConcurrencyQueue {
    return this.queue;
  }

  getCooldownGate(): ProviderCooldownGate {
    return this.cooldown;
  }

  contextWindowTokens(model: string): number | undefined {
    return this.inner.contextWindowTokens?.(model);
  }

  outputReserveTokens(model: string): number | undefined {
    return this.inner.outputReserveTokens?.(model);
  }

  private async acquire(request: ModelRequest, providerKey: string): Promise<() => void> {
    let wasQueued = false;
    for (;;) {
      await this.cooldown.wait(providerKey, request.signal);
      const release = await this.queue.acquire(request.signal, info => {
        wasQueued = true;
        request.onQueued?.(info);
      });
      if (this.cooldown.remainingMs(providerKey) > 0) {
        release();
        continue;
      }
      try {
        if (wasQueued) request.onAcquired?.();
        request.signal?.throwIfAborted();
        return release;
      } catch (error) {
        release();
        throw error;
      }
    }
  }

  async complete(request: ModelRequest): Promise<ModelResponse> {
    const providerKey = this.resolveProviderKey(request.model);
    let release = await this.acquire(request, providerKey);
    try {
      request.signal?.throwIfAborted();
      const inner = this.inner;
      const innerRequest: DispatchRequest = {
        ...request,
        onQueued: undefined,
        onAcquired: undefined,
        onRetry: info => {
          if (info.kind === 'rate_limit') {
            this.cooldown.record(providerKey, info.delayMs > 0 ? info.delayMs : this.defaultRateLimitCooldownMs);
          }
          request.onRetry?.(info);
        },
      };
      if (handlesDispatch in inner) {
        innerRequest[retryWait] = async ms => {
          // onRetry has published any cooldown before we hand off the slot.
          // Nested decorators unwind inside out, then reacquire outside in.
          release();
          await waitForRetry(request, ms);
          release = await this.acquire(request, providerKey);
        };
      } else {
        delete innerRequest[retryWait];
        request.checkDispatch?.();
        request.signal?.throwIfAborted();
        delete innerRequest.checkDispatch;
        if (request.beforeDispatch) {
          request.beforeDispatch();
          request.signal?.throwIfAborted();
          delete innerRequest.beforeDispatch;
        }
      }
      return await inner.complete(innerRequest);
    } catch (error) {
      if (error && typeof error === 'object') {
        const meta = error as { kind?: unknown; retryAfterMs?: unknown };
        if (meta.kind === 'rate_limit') {
          const delay = typeof meta.retryAfterMs === 'number' && meta.retryAfterMs > 0
            ? meta.retryAfterMs
            : this.defaultRateLimitCooldownMs;
          this.cooldown.record(providerKey, delay);
        }
      }
      throw error;
    } finally {
      release();
    }
  }
}
