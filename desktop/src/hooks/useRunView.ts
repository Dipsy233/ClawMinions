import { useCallback, useEffect, useRef, useState } from 'react';
import { initialView, syncPricingView, type Prices, type RunView } from '@claw-view';

/** RunView is intentionally mutated by the shared reducer. Publish revisions in batches. */
export function useRunView() {
  const viewRef = useRef<RunView>(initialView());
  const pricesRef = useRef<Prices>({});
  const [viewTick, setViewTick] = useState(0);
  const timer = useRef<number | null>(null);
  const scheduleViewFlush = useCallback(() => {
    if (timer.current !== null) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      setViewTick(t => t + 1);
    }, 40);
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
