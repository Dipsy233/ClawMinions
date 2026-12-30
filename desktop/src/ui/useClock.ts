import { useEffect, useState } from 'react';

/** Only mounted live indicators subscribe. Hidden windows keep processing events, not animation ticks. */
export function useClock(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    let timer: number | undefined;
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const tick = () => setNow(Date.now());
    function sync() {
      window.clearInterval(timer);
      if (!document.hidden) {
        tick();
        // This clock drives elapsed-time and throughput labels, not animation; keep it
        // live for reduced-motion users as well.
        timer = window.setInterval(tick, 1000);
      }
    }
    sync();
    document.addEventListener('visibilitychange', sync);
    reducedMotion.addEventListener('change', sync);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', sync);
      reducedMotion.removeEventListener('change', sync);
    };
  }, [active]);
  return now;
}
