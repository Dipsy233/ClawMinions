import { useCallback, useEffect, useRef, useState } from 'react';
import { initialView, syncPricingView, type Prices, type RunView } from '@claw-view';

const DEFAULT_FLUSH_MS = 34;
const STREAM_DELTA_FLUSH_MS = 80;

/**
 * RunView is intentionally mutated by the shared reducer.
 * Publish revisions in batches: high-frequency streaming deltas coalesce at 80ms + rAF alignment
 * while lifecycle/message events flush faster (~34ms) to keep interaction snappy.
 */
export function useRunView() {
  const viewRef = useRef<RunView>(initialView());
  const pricesRef = useRef<Prices>({});
  const [viewTick, setViewTick] = useState(0);
  const timer = useRef<number | null>(null);
  const raf = useRef<number | null>(null);
  const timerDelay = useRef<number>(DEFAULT_FLUSH_MS);

  const cancelPending = useCallback(() => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    if (raf.current !== null) {
      window.cancelAnimationFrame(raf.current);
      raf.current = null;
    }
  }, []);

  const scheduleViewFlush = useCallback((streamingDelta = false) => {
    const targetDelay = streamingDelta ? STREAM_DELTA_FLUSH_MS : DEFAULT_FLUSH_MS;

    // If a rAF is already queued for the next paint, let it flush immediately.
    if (raf.current !== null) return;

    if (timer.current !== null) {
      // Upgrade an already-scheduled slower delta flush when a lifecycle/non-delta event arrives.
      if (targetDelay < timerDelay.current) {
        window.clearTimeout(timer.current);
        timer.current = null;
      } else {
        return;
      }
    }

    timerDelay.current = targetDelay;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (streamingDelta && typeof window.requestAnimationFrame === 'function') {
        raf.current = window.requestAnimationFrame(() => {
          raf.current = null;
          setViewTick((t) => t + 1);
        });
      } else {
        setViewTick((t) => t + 1);
      }
    }, targetDelay);
  }, []);

  const clearView = useCallback(() => {
    cancelPending();
    viewRef.current = initialView();
    syncPricingView(viewRef.current, pricesRef.current);
    setViewTick((t) => t + 1);
  }, [cancelPending]);

  useEffect(() => cancelPending, [cancelPending]);

  return { viewRef, pricesRef, viewTick, scheduleViewFlush, clearView };
}
