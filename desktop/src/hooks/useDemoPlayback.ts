import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { playDmChime } from '../lib/sound';
import { Playhead } from '../lib/playhead';
import {
  DEMO_ANSWER_AT,
  DEMO_ASK_AT,
  DEMO_CHOICES,
  DEMO_CREW,
  DEMO_OPENING_AT,
  demoBeats,
  demoEnd,
  demoMessages,
  demoNavDoneAt,
  demoPhase,
  demoPhaseTimes,
  demoTime,
  hasDemoTeam,
  isDemoAsking,
  isDemoDone,
  type DemoChoice,
  type DemoMoment,
} from '../lib/demoData';
import type { DemoFollowUp } from '../components/chat/types';
import type { AppMode } from '../types/bridge';

/** Script seconds per real second. */
export const DEMO_SPEEDS = [5, 10, 2] as const;
/** Content must not move while the visitor is clicking or typing in it. */
const INTERACTION_HOLD_MS = 1600;

export interface UseDemoPlaybackOptions {
  mode: AppMode;
  room: string;
  /** Playback, not scrubbing, just reached the question. */
  onReachQuestion?: () => void;
}

const prefersStill = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function useDemoPlayback({ mode, room, onReachQuestion }: UseDemoPlaybackOptions) {
  const opening = useMemo(() => (prefersStill() ? DEMO_ASK_AT : DEMO_OPENING_AT), []);
  const playhead = useMemo(() => new Playhead(opening * 1000), [opening]);
  const [moment, setMoment] = useState<DemoMoment>({ clock: opening, choice: 0, answer: '' });
  /** Furthest second recorded on the current branch. */
  const [edge, setEdge] = useState(opening);
  const [playing, setPlaying] = useState(mode === 'demo' && !prefersStill());
  const [speed, setSpeed] = useState<number>(DEMO_SPEEDS[0]);
  const [option, setOption] = useState<DemoChoice>(0);
  const [draft, setDraft] = useState('');
  const [fileIdx, setFileIdx] = useState(1);
  const [old, setOld] = useState(false);
  const [wide, setWide] = useState(false);
  const [day, setDay] = useState(false);
  const [menu, setMenu] = useState(false);
  const [followUps, setFollowUps] = useState<DemoFollowUp[]>([]);
  const [seenByRoom, setSeenByRoom] = useState<Record<string, number>>({});
  const reached = useRef(onReachQuestion);
  reached.current = onReachQuestion;

  /** Rest on the last script event at or before `seconds`. */
  const arrive = useCallback((seconds: number, choice: DemoChoice, answer?: string) => {
    const clock = demoBeats(choice).findLast((beat) => beat <= seconds + 1e-6) ?? 0;
    setMoment((prev) => prev.clock === clock && prev.choice === choice && answer === undefined
      ? prev : { clock, choice, answer: answer ?? prev.answer });
    setEdge((prev) => Math.max(prev, clock));
  }, []);

  const resetPreview = useCallback(() => {
    setOld(false);
    setWide(false);
    setMenu(false);
    setDay(false);
  }, []);

  const { choice, answer } = moment;
  const answered = answer !== '';

  useEffect(() => {
    if (mode !== 'demo' || !playing) return;
    let frame = 0;
    let last = performance.now();
    let holdUntil = 0;
    let checkedAt = 0;
    const from = playhead.ms / 1000;
    const stop = from < DEMO_ASK_AT ? DEMO_ASK_AT : demoEnd(choice);
    const hold = (event: Event) => {
      if (!(event.target as Element | null)?.closest?.('.track-stage')) holdUntil = performance.now() + INTERACTION_HOLD_MS;
    };
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      // The first frame can be stamped before this effect ran.
      const elapsed = Math.min(100, Math.max(0, now - last));
      last = now;
      if (now - checkedAt > 200) {
        checkedAt = now;
        if (document.querySelector('[role="dialog"], .chat-search-bar')) holdUntil = Math.max(holdUntil, now + 250);
      }
      if (now < holdUntil) return;
      const next = Math.min(stop, playhead.ms / 1000 + (elapsed / 1000) * speed);
      playhead.move(next * 1000);
      arrive(next, choice);
      if (next >= stop) {
        setPlaying(false);
        if (stop === DEMO_ASK_AT) reached.current?.();
      }
    };
    frame = requestAnimationFrame(tick);
    document.addEventListener('pointerdown', hold, true);
    document.addEventListener('keydown', hold, true);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('pointerdown', hold, true);
      document.removeEventListener('keydown', hold, true);
    };
  }, [mode, playing, speed, choice, arrive, playhead]);

  // Chime for what reaches the user, once the browser allows sound at all.
  const chimed = useRef(moment.clock);
  useEffect(() => {
    const { clock } = moment;
    const before = chimed.current;
    chimed.current = clock;
    if (mode !== 'demo' || !playing || clock <= before || !navigator.userActivation?.hasBeenActive) return;
    if ([DEMO_ASK_AT, demoNavDoneAt(moment.choice), demoEnd(moment.choice)].some((at) => before < at && at <= clock)) playDmChime();
  }, [mode, moment, playing]);

  const commit = useCallback((picked: DemoChoice, note: string) => {
    const text = [DEMO_CHOICES[picked], note.trim()].filter(Boolean).join(' · ');
    if (picked !== choice || !answered) setEdge(DEMO_ANSWER_AT);
    setDraft('');
    resetPreview();
    return text;
  }, [answered, choice, resetPreview]);

  /** Look at any instant. Before the question is answered the run simply has no later part. */
  const seek = useCallback((seconds: number) => {
    const limit = answered ? demoEnd(choice) : DEMO_ASK_AT;
    const target = Math.min(limit, Math.max(0, seconds));
    setPlaying(false);
    resetPreview();
    playhead.move(target * 1000);
    arrive(target, choice);
  }, [answered, arrive, choice, playhead, resetPreview]);

  /** Phases past the question take the highlighted option when nobody answered yet. */
  const goPhase = useCallback((index: number) => {
    const phase = Math.min(5, Math.max(0, index));
    if (phase <= 3 || answered) { seek(demoPhaseTimes(choice)[phase]!); return; }
    const text = commit(option, draft);
    const target = demoPhaseTimes(option)[phase]!;
    setPlaying(false);
    playhead.move(target * 1000);
    arrive(target, option, text);
  }, [answered, arrive, choice, commit, draft, option, playhead, seek]);

  const stepPhase = useCallback((delta: 1 | -1) => goPhase(demoPhase(moment) + delta), [goPhase, moment]);

  const togglePlay = useCallback(() => {
    if (playing) { setPlaying(false); return; }
    if (isDemoAsking(moment) || isDemoDone(moment)) {
      playhead.move(0);
      arrive(0, choice);
    }
    resetPreview();
    setPlaying(true);
  }, [arrive, choice, moment, playhead, playing, resetPreview]);

  const cycleSpeed = useCallback(() => {
    setSpeed((prev) => DEMO_SPEEDS[(DEMO_SPEEDS.indexOf(prev as (typeof DEMO_SPEEDS)[number]) + 1) % DEMO_SPEEDS.length]!);
  }, []);

  const selectOption = useCallback((picked: DemoChoice, onSelect?: () => void) => {
    setOption(picked);
    setOld(false);
    setWide(false);
    setMenu(picked === 1);
    onSelect?.();
  }, []);

  const submitAnswer = useCallback(() => {
    const text = commit(option, draft);
    playhead.move(DEMO_ANSWER_AT * 1000);
    arrive(DEMO_ANSWER_AT, option, text);
    setPlaying(!prefersStill());
    if (prefersStill()) { playhead.move(demoEnd(option) * 1000); arrive(demoEnd(option), option, text); }
  }, [arrive, commit, draft, option, playhead]);

  const submitFollowUp = useCallback((text: string, targetRoom: string, toIdx?: number) => {
    setFollowUps((prev) => [...prev, { t: demoTime(moment.clock), text, room: targetRoom, toIdx }]);
  }, [moment.clock]);

  useEffect(() => {
    if (mode !== 'demo') return;
    setSeenByRoom((prev) => ((prev[room] ?? -1) === moment.clock ? prev : { ...prev, [room]: moment.clock }));
  }, [mode, room, moment.clock]);

  const unreadByRoom = useMemo((): Record<string, number> => {
    const toUser = [14, DEMO_ASK_AT, demoNavDoneAt(choice), demoEnd(choice)];
    const peers = demoMessages(moment);
    const count = (target: string, times: number[]) => {
      const seen = seenByRoom[target] ?? opening;
      return times.filter((at) => at > seen && at <= moment.clock).length;
    };
    const involving = (id: number) => peers.filter((m) => m.from === id || m.to === id).map((m) => m.at);
    const totals: Record<string, number> = {
      dm: count('dm', toUser),
      root: count('root', [14, DEMO_ASK_AT, demoEnd(choice), ...involving(0)]),
      ...(hasDemoTeam(moment) ? {
        team: count('team', [...peers.map((m) => m.at), ...toUser.slice(1)]),
        ...Object.fromEntries(DEMO_CREW.slice(1).map((m) => [String(m.id),
          count(String(m.id), [...involving(m.id), ...(m.id === 2 ? [demoNavDoneAt(choice)] : [])])])),
      } : {}),
    };
    delete totals[room];
    return Object.fromEntries(Object.entries(totals).filter(([, n]) => n > 0));
  }, [choice, moment, opening, room, seenByRoom]);

  return {
    moment, edge, playhead, playing, speed,
    option, draft, setDraft, followUps, unreadByRoom,
    preview: { old, wide, day, menu }, setOld, setWide, setDay, setMenu,
    fileIdx, setFileIdx,
    pause: useCallback(() => setPlaying(false), []),
    seek, goPhase, stepPhase, togglePlay, cycleSpeed, selectOption, submitAnswer, submitFollowUp,
  };
}
