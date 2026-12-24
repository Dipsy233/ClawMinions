import { useMemo } from 'react';
import { Icon } from '../Icons';
import {
  DEMO_FILES, DEMO_PHASES, demoEnd, demoPhase, demoPhaseTimes, demoScore, isDemoAsking, isDemoDone,
} from '../../lib/demoData';
import type { useDemoPlayback } from '../../hooks/useDemoPlayback';
import { TrackStage } from './TrackStage';

/** Tracks of the scripted demo: seeking replays the whole workspace at that instant. */
export function DemoTracks({ demo, onOpenMember, onOpenFile, onAnswer }: {
  demo: ReturnType<typeof useDemoPlayback>;
  onOpenMember: (room: string) => void;
  onOpenFile: (index: number) => void;
  onAnswer: () => void;
}) {
  const { moment, edge, playing } = demo;
  const score = useMemo(() => demoScore(moment, edge), [moment, edge]);
  const phase = demoPhase(moment);
  const chapters = demoPhaseTimes(moment.choice).map((seconds, i) => ({
    label: DEMO_PHASES[i]!, ms: seconds * 1000, current: i === phase,
  }));
  const replay = isDemoAsking(moment) || isDemoDone(moment);
  const label = playing ? '暂停演示' : replay ? '从头重播' : '继续播放';
  return (
    <TrackStage
      score={score}
      playhead={demo.playhead}
      at={moment.clock * 1000}
      total={demoEnd(moment.choice) * 1000}
      chapters={chapters}
      onChapter={demo.goPhase}
      onSeek={(ms) => demo.seek(ms / 1000)}
      onOpenMember={onOpenMember}
      onOpenFile={(path) => onOpenFile(DEMO_FILES.findIndex((file) => file.dir + file.name === path))}
      onAnswer={onAnswer}
      transport={(
        <button type="button" className="track-play" onClick={demo.togglePlay} aria-label={label} title={label}>
          <Icon name={playing ? 'pause' : replay ? 'refresh' : 'play'} />
        </button>
      )}
      actions={(
        <button type="button" className="track-btn" onClick={demo.cycleSpeed} aria-label={`播放速度 ${demo.speed} 倍`} title="播放速度">
          {demo.speed}×
        </button>
      )}
    />
  );
}
