/**
 * Global FIFO concurrency queue for in-flight LLM API requests.
 * Supports dynamic limit hot-reloading and AbortSignal cancellation without leaking slots.
 */
export interface RequestQueueInfo {
  position: number;
  active: number;
  limit: number;
}

interface Waiter {
  signal?: AbortSignal;
  onAbort?: () => void;
  resolve: (release: () => void) => void;
  reject: (reason: unknown) => void;
  settled: boolean;
}

export class RequestConcurrencyQueue {
  private limit: number;
  private active = 0;
  private readonly waiters: Waiter[] = [];

  constructor(limit = 0) {
    this.limit = RequestConcurrencyQueue.normalizeLimit(limit);
  }

  private static normalizeLimit(limit: number): number {
    if (!Number.isSafeInteger(limit) || limit < 0) {
      throw new Error('maxConcurrent must be an integer >= 0');
    }
    return limit;
  }

  getLimit(): number {
    return this.limit;
  }

  getActive(): number {
    return this.active;
  }

  getPending(): number {
    return this.waiters.length;
  }

  /** Update concurrency limit at runtime. Raising or removing the limit immediately drains queued waiters in FIFO order. */
  setLimit(limit: number): void {
    this.limit = RequestConcurrencyQueue.normalizeLimit(limit);
    this.drain();
  }

  /** Acquire one request slot. Returns an idempotent release function. */
  acquire(signal?: AbortSignal, onQueued?: (info: RequestQueueInfo) => void): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason);
    }
    if (this.limit === 0 || (this.active < this.limit && this.waiters.length === 0)) {
      this.active++;
      return Promise.resolve(this.createRelease());
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        resolve,
        reject,
        settled: false,
      };
      const cancel = (reason: unknown): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        if (waiter.onAbort) signal?.removeEventListener('abort', waiter.onAbort);
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(reason);
      };
      if (signal) {
        waiter.onAbort = () => cancel(signal.reason);
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
      try {
        onQueued?.({ position: this.waiters.length, active: this.active, limit: this.limit });
      } catch (error) {
        // A rejected acquire must never receive a release handle during a later drain.
        cancel(error);
      }
    });
  }

  private createRelease(): () => void {
    let released = false;
    return (): void => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
      this.drain();
    };
  }

  private drain(): void {
    while (this.waiters.length > 0 && (this.limit === 0 || this.active < this.limit)) {
      const waiter = this.waiters.shift()!;
      if (waiter.settled) continue;
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener('abort', waiter.onAbort);
      }
      if (waiter.signal?.aborted) {
        waiter.settled = true;
        waiter.reject(waiter.signal.reason);
        continue;
      }
      waiter.settled = true;
      this.active++;
      waiter.resolve(this.createRelease());
    }
  }
}
