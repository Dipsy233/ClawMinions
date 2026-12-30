import { useEffect, useState } from 'react';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Zero-dependency exit-animation lifecycle hook.
 * - `open = true`  -> immediately `{ mounted: true, state: 'open' }`
 * - `open = false` -> `{ mounted: true, state: 'closed' }`, then unmounts after `durationMs`
 *   (or immediately when `prefers-reduced-motion: reduce` / `durationMs <= 0`).
 */
export function usePresence(
  open: boolean,
  durationMs = 140,
): { mounted: boolean; state: 'open' | 'closed' } {
  const [mounted, setMounted] = useState(open);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    const delay = prefersReducedMotion() ? 0 : Math.max(0, Math.min(durationMs, 145));
    if (delay <= 0) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), delay);
    return () => window.clearTimeout(timer);
  }, [open, durationMs]);

  return {
    mounted: open || mounted,
    state: open ? 'open' : 'closed',
  };
}
