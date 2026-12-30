import { useCallback, useEffect, useRef, useState } from 'react';
import type { DrawerTab } from '../bridge/types';

/** The desktop rail is part of the layout. Only its narrow overlay intercepts navigation. */
export function useWorkbenchLayout() {
  const [small] = useState(() => matchMedia('(max-width: 1099px)'));
  const [narrow, setNarrow] = useState(small.matches);
  const [docked, setDocked] = useState(true);
  const [sessionsOverlay, setSessionsOverlay] = useState(false);
  const [panel, setPanel] = useState<'closed' | 'side' | 'reading'>('closed');
  const panelOpen = panel !== 'closed';
  const reading = panel === 'reading';
  const sessionsOpen = narrow ? sessionsOverlay : docked && !reading;
  const setPanelOpen = useCallback((open: boolean) => {
    if (open) setSessionsOverlay(false);
    setPanel(current => !open ? 'closed' : current === 'closed' ? 'side' : current);
  }, []);
  const exitReading = useCallback(() => setPanel(current => current === 'reading' ? 'side' : current), []);
  const revealChat = useCallback(() => {
    setSessionsOverlay(false);
    if (small.matches) setPanel('closed');
    else exitReading();
  }, [small, exitReading]);
  const setSessionsOpen = useCallback((open: boolean) => {
    if (open) revealChat();
    if (small.matches) setSessionsOverlay(open);
    else setDocked(open);
  }, [small, revealChat]);
  const closeSessionsOverlay = () => {
    if (!sessionsOverlay) return;
    setSessionsOverlay(false);
    document.querySelector<HTMLButtonElement>('.session-toggle')?.focus({ preventScroll: true });
  };
  const toggleReading = () => setPanel(reading ? 'side' : 'reading');
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('diff');
  const [palette, setPalette] = useState<'commands' | 'sessions' | null>(null);
  const paneTrigger = useRef<HTMLElement | null>(null);
  const rememberPaneTrigger = () => { paneTrigger.current = document.activeElement as HTMLElement | null; };
  const closePanes = () => {
    if (sessionsOverlay) { closeSessionsOverlay(); return; }
    setPanelOpen(false);
    // The trigger can be inside the chat, hidden until reading mode has exited.
    const trigger = paneTrigger.current;
    const fallback = document.querySelector<HTMLButtonElement>('button[aria-controls="work"]');
    requestAnimationFrame(() => {
      const target = trigger?.isConnected && trigger !== document.body ? trigger : fallback;
      target?.focus({ preventScroll: true });
    });
  };
  useEffect(() => {
    const compact = matchMedia('(max-width: 1399px)');
    const update = () => {
      setNarrow(small.matches);
      setSessionsOverlay(false);
      if (compact.matches) setPanel(current => current === 'side' ? 'closed' : current);
    };
    for (const query of [small, compact]) query.addEventListener('change', update);
    return () => { for (const query of [small, compact]) query.removeEventListener('change', update); };
  }, [small]);
  return { narrow, panelOpen, setPanelOpen, sessionsOpen, setSessionsOpen, sessionsOverlay, closeSessionsOverlay,
    reading, toggleReading, exitReading, revealChat, drawerTab, setDrawerTab, palette, setPalette, rememberPaneTrigger, closePanes };
}
