import { useCallback, useEffect, useRef, useState } from 'react';
import { playDmChime } from '../lib/sound';
import { DEMO_CHOICES, DEMO_TIMES, getDemoMessages } from '../lib/demoData';
import type { DemoFollowUp } from '../components/ChatPane';
import type { AppMode } from '../types/bridge';

export interface UseDemoPlaybackOptions {
  mode: AppMode;
  room: string;
  setRoom: React.Dispatch<React.SetStateAction<string>>;
}

export function useDemoPlayback({ mode, room, setRoom }: UseDemoPlaybackOptions) {
  const [demoStep, setDemoStep] = useState(3);
  const [demoOption, setDemoOption] = useState(0);
  const [demoOpted, setDemoOpted] = useState(0);
  const [demoAnswerText, setDemoAnswerText] = useState('');
  const [demoDraft, setDemoDraft] = useState('');
  const [demoFileIdx, setDemoFileIdx] = useState(1);
  const [demoOld, setDemoOld] = useState(false);
  const [demoWide, setDemoWide] = useState(false);
  const [demoDay, setDemoDay] = useState(false);
  const [demoMenu, setDemoMenu] = useState(false);
  const [demoPlaying, setDemoPlaying] = useState(false);
  const [demoFollowUps, setDemoFollowUps] = useState<DemoFollowUp[]>([]);
  const [seenDemoStepByRoom, setSeenDemoStepByRoom] = useState<Record<string, number>>({ dm: 3 });
  const demoTimerRef = useRef<number | null>(null);

  const goDemoStep = useCallback(
    (n: number, auto = false) => {
      if (demoTimerRef.current !== null) {
        window.clearTimeout(demoTimerRef.current);
        demoTimerRef.current = null;
      }
      if (n < demoStep) setSeenDemoStepByRoom({});
      if (n > demoStep && (n === 1 || n === 3 || n === 4 || n === 5)) playDmChime();
      if (n === 0) setRoom((current) => (['root', 'ledger'].includes(current) ? current : 'dm'));
      setDemoStep(n);
      if (n >= 4 && !demoOpted) {
        const picked = DEMO_CHOICES[demoOption] ?? '';
        setDemoOpted(demoOption);
        setDemoAnswerText([picked, demoDraft.trim()].filter(Boolean).join(' · '));
      }
      setDemoOld(false);
      setDemoWide(false);
      setDemoMenu(false);
      setDemoDay(false);
      setDemoPlaying(auto && n !== 3 && n < 5);
    },
    [demoStep, demoOption, demoOpted, demoDraft, setRoom],
  );

  // Clean effect-driven auto-play for Demo mode (no stale closures, stops cleanly on mode switch)
  useEffect(() => {
    if (mode !== 'demo' || !demoPlaying) return;
    if (demoStep === 3 || demoStep >= 5) {
      setDemoPlaying(false);
      return;
    }
    const id = window.setTimeout(() => {
      goDemoStep(demoStep + 1, true);
    }, 2600);
    demoTimerRef.current = id;
    return () => {
      window.clearTimeout(id);
      if (demoTimerRef.current === id) demoTimerRef.current = null;
    };
  }, [mode, demoPlaying, demoStep, goDemoStep]);

  // Mark currently viewed demo room as seen
  useEffect(() => {
    if (mode !== 'demo' || room === 'ledger') return;
    setSeenDemoStepByRoom((prev) => {
      if ((prev[room] ?? -1) === demoStep) return prev;
      return { ...prev, [room]: demoStep };
    });
  }, [mode, room, demoStep]);

  const computeDemoUnread = useCallback((): Record<string, number> => {
    const out: Record<string, number> = {};
    const ms = getDemoMessages(demoStep, '');
    const checkDemoRoom = (target: string, countFn: (seenStep: number) => number) => {
      if (room === target) return;
      const seenStep = seenDemoStepByRoom[target] ?? 0;
      if (demoStep <= seenStep) return;
      const n = countFn(seenStep);
      if (n > 0) out[target] = n;
    };
    checkDemoRoom('dm', (s) => {
      let n = 0;
      if (demoStep >= 1 && s < 1) n += 1;
      if (demoStep >= 3 && s < 3) n += 1;
      if (demoStep >= 4 && s < 4) n += 1;
      if (demoStep >= 5 && s < 5) n += 1;
      return n;
    });
    checkDemoRoom('root', (s) => {
      const peerCount = ms.filter((a) => a[0] > s && (a[1] === 0 || a[2] === 0)).length;
      let direct = 0;
      if (demoStep >= 1 && s < 1) direct += 1;
      if (demoStep >= 3 && s < 3) direct += 1;
      if (demoStep >= 5 && s < 5) direct += 1;
      return peerCount + direct;
    });
    if (demoStep >= 1) {
      checkDemoRoom('team', (s) => ms.filter((a) => a[0] > s).length + (demoStep >= 5 && s < 5 ? 1 : 0));
      for (const id of [1, 2, 3]) {
        checkDemoRoom(String(id), (s) => {
          const peerCount = ms.filter((a) => a[0] > s && (a[1] === id || a[2] === id)).length;
          const navExtra = id === 2 && demoStep >= 4 && s < 4 ? 1 : 0;
          return peerCount + navExtra;
        });
      }
    }
    return out;
  }, [demoStep, room, seenDemoStepByRoom]);

  const toggleDemoPlay = useCallback(() => {
    if (demoPlaying) {
      if (demoTimerRef.current !== null) {
        window.clearTimeout(demoTimerRef.current);
        demoTimerRef.current = null;
      }
      setDemoPlaying(false);
    } else {
      goDemoStep(demoStep >= 5 || demoStep === 3 ? 0 : demoStep + 1, true);
    }
  }, [demoPlaying, demoStep, goDemoStep]);

  const selectDemoOption = useCallback((idx: number, onSelect?: () => void) => {
    setDemoOption(idx);
    setDemoOld(false);
    setDemoWide(false);
    setDemoMenu(Boolean(idx));
    onSelect?.();
  }, []);

  const submitDemoAnswer = useCallback(() => {
    const picked = DEMO_CHOICES[demoOption] ?? '';
    const extra = demoDraft.trim();
    setDemoAnswerText([picked, extra].filter(Boolean).join(' · '));
    setDemoOpted(demoOption);
    setDemoDraft('');
    goDemoStep(4, true);
  }, [demoDraft, demoOption, goDemoStep]);

  const submitDemoFollowUp = useCallback(
    (text: string, targetRoom: string, toIdx?: number) => {
      setDemoFollowUps((prev) => [
        ...prev,
        { t: DEMO_TIMES[demoStep] ?? '02:04', text, room: targetRoom, toIdx },
      ]);
    },
    [demoStep],
  );

  return {
    demoStep,
    demoOption,
    demoOpted,
    demoDraft,
    setDemoDraft,
    demoAnswerText,
    demoFileIdx,
    setDemoFileIdx,
    demoOld,
    setDemoOld,
    demoWide,
    setDemoWide,
    demoDay,
    setDemoDay,
    demoMenu,
    setDemoMenu,
    demoPlaying,
    setDemoPlaying,
    demoFollowUps,
    goDemoStep,
    toggleDemoPlay,
    selectDemoOption,
    submitDemoAnswer,
    submitDemoFollowUp,
    computeDemoUnread,
  };
}
