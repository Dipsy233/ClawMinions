import { useCallback, useEffect, useRef, useState } from 'react';
import { initialView, syncPricingView, type Prices, type RunView } from '@claw-view';

const DEFAULT_FLUSH_MS = 40;
const STREAM_DELTA_FLUSH_MS = 90;

/**
 * RunView is intentionally mutated by the shared reducer.
 * Publish revisions in batches: high-frequency streaming deltas coalesce at 90ms
 * while lifecycle/message events flush faster (40ms) to keep interaction snappy.
 */
export function useRunView() {
  const viewRef = useRef<RunView>(initialView());
  const pricesRef = useRef<Prices>({});
  const [viewTick, setViewTick] = useState(0);
  const timer = useRef<number | null>(null);
  const timerDelay = useRef<number>(DEFAULT_FLUSH_MS);

  const scheduleViewFlush = useCallback((streamingDelta = false) => {
    const targetDelay = streamingDelta ? STREAM_DELTA_FLUSH_MS : DEFAULT_FLUSH_MS;
    if (timer.current !== null) {
      // Upgrade an already-scheduled slower delta flush when a non-delta event arrives.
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
      setViewTick(t => t + 1);
    }, targetDelay);
  }, []);

  const clearView = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    viewRef.current = initialView();
    syncPricingView(viewRef.current, pricesRef.current);
    setViewTick(t => t + 1);
  }, []);

  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);

  return { viewRef, pricesRef, viewTick, scheduleViewFlush, clearView };
}
