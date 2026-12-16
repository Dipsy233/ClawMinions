import { useEffect, useLayoutEffect, useRef } from 'react';

/** Keep one window subscription without capturing stale action closures. */
export function useKeyboardShortcuts(onKeyDown: (event: KeyboardEvent) => void) {
  const handler = useRef(onKeyDown);
  useLayoutEffect(() => { handler.current = onKeyDown; });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => handler.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);
}
