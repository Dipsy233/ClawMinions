import { useEffect, useMemo, useRef, useState } from 'react';
import type { RunView } from '@claw-view';
import { useClock } from '../../hooks/useClock';
import { Playhead } from '../../lib/playhead';
import { liveScore } from '../../lib/tracks';
import { TrackStage } from './TrackStage';

/** Streaming can bump the view many times a second; the tracks do not need every one. */
const REFRESH_MS = 250;

function useThrottled(value: number): number {
  const [shown, setShown] = useState(value);
  const last = useRef(0);
  useEffect(() => {
    const wait = Math.max(0, last.current + REFRESH_MS - performance.now());
    const timer = window.setTimeout(() => { last.current = performance.now(); setShown(value); }, wait);
    return () => window.clearTimeout(timer);
  }, [value]);
  return shown;
}

/** Tracks of the live run: seeking moves the conversation and files, never the run itself. */
export function LiveTracks({ view, revision, onSeek, onFollow, onOpenMember, onOpenFile, onAnswer }: {
  view: RunView;
  revision: number;
  /** Epoch milliseconds the user wants to look at. */
  onSeek: (at: number) => void;
  onFollow: () => void;
  onOpenMember: (room: string) => void;
  onOpenFile: (path: string) => void;
  onAnswer: () => void;
}) {
  const running = view.status === 'running';
  const shown = useThrottled(revision);
  const second = useClock(running);
  const score = useMemo(() => liveScore(view, Date.now()), [view, view.runId, shown, second]);
  const recording = useMemo(() => new Playhead(), []);
  const cursor = useMemo(() => new Playhead(), []);
  const [looking, setLooking] = useState<number | null>(null);

  useEffect(() => setLooking(null), [view.runId]);

  useEffect(() => {
    if (!running) { recording.move(score.end); return; }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { recording.move(Date.now() - view.startedAt); return; }
    let frame = requestAnimationFrame(function tick() {
      recording.move(Date.now() - view.startedAt);
      frame = requestAnimationFrame(tick);
    });
    return () => cancelAnimationFrame(frame);
  }, [recording, running, score.end, view.startedAt]);

  return (
    <TrackStage
      score={score}
      playhead={looking === null ? recording : cursor}
      recording={recording}
      at={looking ?? score.end}
      onSeek={(ms, done) => {
        const target = Math.min(ms, recording.ms);
        cursor.move(target);
        setLooking(target);
        if (done) onSeek(view.startedAt + target);
      }}
      onOpenMember={onOpenMember}
      onOpenFile={onOpenFile}
      onAnswer={onAnswer}
      actions={looking !== null && (
        <button type="button" className="track-btn is-text" onClick={() => { setLooking(null); onFollow(); }}>
          回到现在
        </button>
      )}
    />
  );
}
