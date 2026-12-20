import { useEffect, useRef, useState } from 'react';
import type { DrawerTab } from '../types/bridge';

/** Cohesive layout state: responsive panes, focus restoration and drawer selection. */
export function useWorkbenchLayout() {
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 1099px)').matches);
  const [miniRail, setMiniRail] = useState(() => matchMedia('(min-width: 640px) and (max-width: 1099px)').matches);
  const [railOpen, setRailOpen] = useState(() => matchMedia('(min-width: 640px)').matches);
  const [panelOpen, setPanelOpen] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('diff');
  const [palette, setPalette] = useState<'commands' | 'sessions' | null>(null);
  const paneTrigger = useRef<HTMLElement | null>(null);
  const rememberPaneTrigger = () => { paneTrigger.current = document.activeElement as HTMLElement | null; };
  const railVisible = railOpen && !(narrow && panelOpen);
  const closePanes = () => { setPanelOpen(false); setRailOpen(false); paneTrigger.current?.focus(); };
  const toggleRail = () => { rememberPaneTrigger(); if (narrow && panelOpen) setPanelOpen(false); setRailOpen(!railVisible); };
  useEffect(() => {
    const small = matchMedia('(max-width: 1099px)');
    const half = matchMedia('(min-width: 640px) and (max-width: 1099px)');
    const compact = matchMedia('(max-width: 1399px)');
    const update = () => { setNarrow(small.matches); setMiniRail(half.matches); setRailOpen(!small.matches || half.matches); if (compact.matches) setPanelOpen(false); };
    for (const query of [small, half, compact]) query.addEventListener('change', update);
    return () => { for (const query of [small, half, compact]) query.removeEventListener('change', update); };
  }, []);
  return { narrow, miniRail, railVisible, railOpen, setRailOpen, panelOpen, setPanelOpen, sessionsOpen, setSessionsOpen,
    drawerTab, setDrawerTab, palette, setPalette, paneTrigger, rememberPaneTrigger, closePanes, toggleRail };
}
