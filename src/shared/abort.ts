export function checkAbort(signal: AbortSignal): void {
  signal.throwIfAborted();
}
