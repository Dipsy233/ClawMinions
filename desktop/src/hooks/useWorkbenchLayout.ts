import { useCallback, useEffect, useRef, useState } from 'react';
import type { DrawerTab } from '../types/bridge';

/** Cohesive layout state: responsive panes, focus restoration and drawer selection. */
export function useWorkbenchLayout() {
  const [small] = useState(() => matchMedia('(max-width: 1099px)'));
  const [narrow, setNarrow] = useState(small.matches);
  const [miniRail, setMiniRail] = useState(() => matchMedia('(min-width: 640px) and (max-width: 1099px)').matches);
  const [railOpen, setRailOpen] = useState(() => matchMedia('(min-width: 640px)').matches);
  const [expanded, setExpanded] = useState(false);
  const [panel, setPanel] = useState<'closed' | 'side' | 'reading'>('closed');
  const panelOpen = panel !== 'closed';
  const reading = panel === 'reading';
  const setPanelOpen = useCallback((open: boolean) => {
    setPanel(current => !open ? 'closed' : current === 'closed' ? 'side' : current);
  }, []);
  const exitReading = useCallback(() => setPanel(current => current === 'reading' ? 'side' : current), []);
  // Navigation (including a new session) must reveal its target without refocusing the old pane trigger.
  const revealChat = useCallback(() => {
    if (small.matches) setPanel('closed');
    else exitReading();
  }, [small, exitReading]);
  const toggleReading = () => setPanel(reading ? 'side' : 'reading');
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('diff');
  const [palette, setPalette] = useState<'commands' | 'sessions' | null>(null);
  const paneTrigger = useRef<HTMLElement | null>(null);
  const rememberPaneTrigger = () => { paneTrigger.current = document.activeElement as HTMLElement | null; };
  const railVisible = railOpen && !(narrow && panelOpen);
  // The mid-size avatar rail is a permanent track. Expand over the feed, not into it.
  const railOverlay = narrow && railVisible && (!miniRail || expanded);
  const expandRail = () => { rememberPaneTrigger(); setExpanded(true); };
  const closePanes = () => {
    setExpanded(false);
    setPanelOpen(false);
    if (narrow && !miniRail) setRailOpen(false);
    // The trigger can be inside the chat, hidden until reading mode has exited.
    const trigger = paneTrigger.current;
    const fallback = document.querySelector<HTMLButtonElement>('button[aria-controls="work"]');
    requestAnimationFrame(() => {
      const target = trigger?.isConnected && trigger !== document.body ? trigger : fallback;
      target?.focus({ preventScroll: true });
    });
  };
  useEffect(() => {
    if (!railVisible || sessionsOpen || !miniRail) setExpanded(false);
  }, [railVisible, sessionsOpen, miniRail]);
  const toggleRail = () => {
    rememberPaneTrigger();
    if (narrow && panelOpen) setPanelOpen(false);
    else exitReading();
    setRailOpen(reading || !railVisible);
  };
  useEffect(() => {
    const half = matchMedia('(min-width: 640px) and (max-width: 1099px)');
    const compact = matchMedia('(max-width: 1399px)');
    const update = () => {
      setNarrow(small.matches);
      setMiniRail(half.matches);
      setRailOpen(!small.matches || half.matches);
      if (compact.matches) setPanel(current => current === 'side' ? 'closed' : current);
    };
    for (const query of [small, half, compact]) query.addEventListener('change', update);
    return () => { for (const query of [small, half, compact]) query.removeEventListener('change', update); };
  }, [small]);
  return { narrow, miniRail, railVisible, railOverlay, expandRail, panelOpen, setPanelOpen, sessionsOpen, setSessionsOpen,
    reading, toggleReading, exitReading, revealChat, drawerTab, setDrawerTab, palette, setPalette, rememberPaneTrigger, closePanes, toggleRail };
}
