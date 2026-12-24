import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from '../Avatar';
import { Icon } from '../Icons';
import { fmtElapsed } from '../../lib/format';
import type { Playhead } from '../../lib/playhead';
import { mergeClips, rulerTicks, timeScale, type Score, type TrackClip, type TrackLane, type TrackLink } from '../../lib/tracks';

export interface TrackChapter {
  label: string;
  ms: number;
  current: boolean;
}

export interface TrackStageProps {
  score: Score;
  /** Position being looked at. */
  playhead: Playhead;
  /** Live recording position; clips still running extend to it. */
  recording?: Playhead;
  /** `playhead` at the last event, for text that must not change every frame. */
  at: number;
  /** Total length, when known. */
  total?: number;
  /** Transport buttons shown beside the time code. */
  transport?: React.ReactNode;
  actions?: React.ReactNode;
  chapters?: TrackChapter[];
  onChapter?: (index: number) => void;
  /** `done` is false while the pointer is still dragging. */
  onSeek: (ms: number, done: boolean) => void;
  onOpenMember: (room: string) => void;
  onOpenFile?: (path: string) => void;
  onAnswer?: () => void;
}

const COLLAPSED_KEY = 'clawminions.desktop.tracks.v1';
const CHAPTER_MIN_PX = 44;
/** Reaching for a chapter with the pointer should not need pixel precision. */
const CHAPTER_SNAP_PX = 8;
const TICK_MIN_PX = 76;
const TICK_LABEL_PX = 38;

const pct = (value: number) => `${(value * 100).toFixed(3)}%`;
/** A run rarely fits below this window height with full-size tracks. */
const SHORT_WINDOW = '(max-height: 640px)';

function useTracksCollapsed(): [boolean, () => void] {
  const [stored, setStored] = useState<string | null>(() => {
    try { return localStorage.getItem(COLLAPSED_KEY); } catch { return null; }
  });
  const [short, setShort] = useState(() => matchMedia(SHORT_WINDOW).matches);
  useEffect(() => {
    const query = matchMedia(SHORT_WINDOW);
    const update = () => setShort(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  const collapsed = stored ? stored === 'collapsed' : short;
  const toggle = () => {
    const next = collapsed ? 'open' : 'collapsed';
    setStored(next);
    try { localStorage.setItem(COLLAPSED_KEY, next); } catch { /* Session-only preference. */ }
  };
  return [collapsed, toggle];
}

const LaneClips = React.memo(function LaneClips({ clips, x, color, resolution }: {
  clips: TrackClip[];
  x: (ms: number) => number;
  color: string;
  resolution: number;
}) {
  return mergeClips(clips, resolution).map((clip) => {
    const left = x(clip.start);
    const width = clip.end === null ? `calc((var(--edge) - ${left.toFixed(5)}) * 100%)` : pct(x(clip.end) - left);
    return (
      <span
        key={clip.id}
        className="track-clip"
        data-clip={clip.id}
        data-kind={clip.kind}
        data-running={clip.end === null || undefined}
        data-failed={clip.failed || undefined}
        style={{ left: pct(left), width, '--c': color } as React.CSSProperties}
      >
        <span>{clip.label}</span>
      </span>
    );
  });
});

type Hover = { x: number; y: number; clip?: TrackClip; link?: TrackLink; lane?: TrackLane };

/**
 * One track per member over a shared ruler. Everything below it follows the playhead.
 *
 * The drawing itself is decorative for assistive technology: the ruler slider carries the position
 * and what happens there, and the same events are readable in the conversation.
 */
export function TrackStage({
  score, playhead, recording, at, total, transport, actions, chapters, onChapter,
  onSeek, onOpenMember, onOpenFile, onAnswer,
}: TrackStageProps) {
  const [collapsed, toggleCollapsed] = useTracksCollapsed();
  const stage = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const slider = useRef<HTMLInputElement>(null);
  const timecode = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<Hover | null>(null);
  const [scrubbing, setScrubbing] = useState(false);

  const scale = useMemo(() => timeScale(score), [score]);
  const seconds = scale.length / 1000;
  const resolution = (scale.length / Math.max(1, width)) * 2;
  const ticks = useMemo(() => rulerTicks(scale, TICK_MIN_PX / Math.max(1, width)), [scale, width]);
  const rowOf = useMemo(() => new Map([['user', 0], ...score.lanes.map((lane, i) => [lane.id, i + 1] as const)]), [score.lanes]);
  const laneById = useMemo(() => new Map(score.lanes.map((lane) => [lane.id, lane])), [score.lanes]);
  const colorOf = (id: string) => laneById.get(id)?.color ?? 'var(--m-you)';
  const nameOf = (id: string) => laneById.get(id)?.name ?? '你';

  useLayoutEffect(() => {
    const element = canvas.current!;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Per-frame position goes straight to CSS; React only renders on events.
  useLayoutEffect(() => {
    const draw = () => {
      const element = canvas.current;
      if (!element) return;
      const head = scale.x(playhead.ms);
      element.style.setProperty('--head', head.toFixed(5));
      element.style.setProperty('--edge', Math.max(head, scale.x(Math.max(score.end, recording?.ms ?? 0))).toFixed(5));
      if (timecode.current) timecode.current.textContent = fmtElapsed(playhead.ms);
      if (slider.current) slider.current.value = String(head * seconds);
    };
    const stop = [playhead.subscribe(draw), recording?.subscribe(draw)];
    draw();
    return () => stop.forEach((off) => off?.());
  }, [playhead, recording, scale, score.end, seconds]);

  const latest = score.links.findLast((link) => link.at <= at + 999);
  const working = score.lanes.filter((lane) => lane.state === 'working').length;
  const asker = score.hold && laneById.get(score.hold.from);

  const msAt = useCallback((clientX: number) => {
    const box = canvas.current!.getBoundingClientRect();
    const px = clientX - box.left;
    const near = chapters?.find((chapter) => Math.abs(scale.x(chapter.ms) * box.width - px) < CHAPTER_SNAP_PX);
    return near ? near.ms : scale.ms(px / box.width);
  }, [chapters, scale]);

  const findTarget = (target: EventTarget): Pick<Hover, 'clip' | 'link' | 'lane'> => {
    const element = (target as Element).closest<HTMLElement>('[data-clip], [data-link]');
    if (element?.dataset.link) return { link: score.links.find((link) => link.id === element.dataset.link) };
    for (const lane of element ? score.lanes : []) {
      const clip = lane.clips.find((item) => item.id === element!.dataset.clip);
      if (clip) return { clip, lane };
    }
    return {};
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      setScrubbing(true);
      setHover(null);
      onSeek(msAt(event.clientX), false);
      return;
    }
    if (event.pointerType === 'touch') return;
    const found = findTarget(event.target);
    if (!found.clip && !found.link) { setHover(null); return; }
    const box = stage.current!.getBoundingClientRect();
    const row = (event.target as Element).closest('.track-row')?.getBoundingClientRect();
    setHover({ ...found, x: event.clientX - box.left, y: (row ? row.bottom : event.clientY + 14) - box.top });
  };

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || (event.target as Element).closest('button')) return;
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    event.currentTarget.releasePointerCapture(event.pointerId);
    setHover(null);
    if (scrubbing) {
      setScrubbing(false);
      onSeek(msAt(event.clientX), true);
      return;
    }
    // Pointer capture retargets events, so look the mark up by position.
    const { clip, link } = findTarget(document.elementFromPoint(event.clientX, event.clientY) ?? event.target);
    // An edit is only there to read once it has landed.
    onSeek(link?.at ?? (clip?.kind === 'edit' && clip.end !== null ? clip.end : msAt(event.clientX)), true);
    if (clip?.file) onOpenFile?.(clip.file);
  };

  const links = score.links.flatMap((link) => {
    const from = rowOf.get(link.from);
    return from === undefined ? [] : link.to.flatMap((to) => {
      const row = rowOf.get(to);
      if (row === undefined || row === from) return [];
      return [{ link, key: `${link.id}-${to}`, top: Math.min(from, row), span: Math.abs(row - from), down: row > from }];
    });
  });

  return (
    <section ref={stage} className={`track-stage ${collapsed ? 'is-collapsed' : ''} ${scrubbing ? 'is-scrubbing' : ''}`}
      data-density={score.lanes.length > 9 ? 'packed' : score.lanes.length > 5 ? 'dense' : undefined}
      aria-label="执行轨道" style={{ '--rows': score.lanes.length + 1 } as React.CSSProperties}>
      <div className="track-body">
        <div className="track-corner">
          {transport}
          <span className="track-time"><span ref={timecode} />{total !== undefined && <small>{fmtElapsed(total)}</small>}</span>
        </div>
        <div className="track-heads">
          <span className="track-head is-you"><Avatar kind="you" size="xs" /><span>你</span></span>
          {score.lanes.map((lane) => (
            <button key={lane.id} type="button" className="track-head" data-state={lane.state}
              aria-label={`${lane.name}，${lane.activity}，进入对话`} title={lane.activity}
              onClick={() => onOpenMember(lane.room)}>
              <Avatar face={lane.face} cls={lane.cls} size="xs" />
              <span>{lane.name}</span>
              <i aria-hidden="true" />
            </button>
          ))}
        </div>
        <div className="track-canvas" ref={canvas} onPointerDown={onPointerDown} onPointerMove={onPointerMove}
          onPointerUp={onPointerUp} onPointerLeave={() => setHover(null)} onLostPointerCapture={() => setScrubbing(false)}>
          <div className="track-ruler">
            {ticks.map((tick) => (
              <span key={tick.ms} className="track-tick" style={{ left: pct(tick.x) }} aria-hidden="true">
                {!chapters && tick.x * width < width - TICK_LABEL_PX && fmtElapsed(tick.ms)}
              </span>
            ))}
            {scale.breaks.map((gap) => (
              <span key={gap.x} className="track-break" style={{ left: pct(gap.x) }} title={`跳过空闲 ${fmtElapsed(gap.ms)}`} aria-hidden="true" />
            ))}
            {chapters && (
              <div role="group" aria-label="演示阶段">
                {chapters.map((chapter, i) => {
                  const left = scale.x(chapter.ms);
                  const last = i === chapters.length - 1;
                  // The last label sits left of its mark and shares the gap with the one before it.
                  const room = last
                    ? (left - scale.x(chapters[i - 1]!.ms)) * width - CHAPTER_MIN_PX
                    : (scale.x(chapters[i + 1]!.ms) - left) * width;
                  return (
                    <button key={chapter.label} type="button" className="track-chapter" aria-pressed={chapter.current}
                      data-tight={room < CHAPTER_MIN_PX || undefined} data-last={last || undefined}
                      style={{ left: pct(left) }} onClick={() => onChapter?.(i)}>
                      {chapter.label}
                    </button>
                  );
                })}
              </div>
            )}
            <input ref={slider} type="range" className="track-slider" min={0} max={seconds} step="any"
              aria-label="播放位置" defaultValue={0}
              aria-valuetext={[fmtElapsed(at), latest && `${nameOf(latest.from)}：${latest.text}`].filter(Boolean).join('，')}
              onKeyDown={(event) => {
                const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[event.key];
                if (!step) return;
                event.preventDefault();
                onSeek(scale.ms(scale.x(playhead.ms) + step / seconds), true);
              }}
              onChange={(event) => onSeek(scale.ms(event.currentTarget.valueAsNumber / seconds), true)} />
          </div>
          <div className="track-rows" aria-hidden="true">
            <div className="track-recorded">
              <div className="track-row is-you" />
              {score.lanes.map((lane) => (
                <div key={lane.id} className="track-row" data-state={lane.state}
                  style={{ '--since': scale.x(lane.since).toFixed(5) } as React.CSSProperties}>
                  <LaneClips clips={lane.clips} x={scale.x} color={lane.color} resolution={resolution} />
                </div>
              ))}
              {links.map(({ link, key, top, span, down }) => (
                <span key={key} className="track-link" data-link={link.id} data-kind={link.kind} data-down={down || undefined}
                  style={{ left: pct(scale.x(link.at)), '--c': colorOf(link.from), '--row': top, '--span': span } as React.CSSProperties} />
              ))}
            </div>
            <span className="track-playhead" />
          </div>
          {score.hold && asker && (
            <button type="button" className="track-hold" style={{ left: pct(scale.x(score.hold.at)) }} onClick={onAnswer}>
              <span>{asker.name} 在等你</span>
            </button>
          )}
        </div>
        <div className="track-actions">
          {actions}
          <button type="button" className="track-btn" onClick={toggleCollapsed} aria-expanded={!collapsed}
            aria-label={collapsed ? '展开轨道' : '收起轨道'} title={collapsed ? '展开轨道' : '收起轨道'}>
            <Icon name={collapsed ? 'down' : 'up'} />
          </button>
        </div>
      </div>
      {!collapsed && (
        <p className="track-caption">
          {latest && (
            <span key={latest.id} style={{ '--c': colorOf(latest.from) } as React.CSSProperties}>
              <b>{nameOf(latest.from)}</b>
              <Icon name="right" className="ico-xs" />
              <b>{latest.to.map(nameOf).join('、')}</b>
              <span>{latest.text}</span>
            </span>
          )}
          <small>{working > 0 ? `${working} 人正在工作` : score.hold ? '时间停在这里，等你决定' : ''}</small>
        </p>
      )}
      {hover && (
        <div className="track-tip" role="presentation" style={{ '--x': `${hover.x}px`, top: hover.y } as React.CSSProperties}>
          {hover.clip && (
            <>
              <b>{hover.lane!.name} · {hover.clip.label}</b>
              {hover.clip.detail && <span>{hover.clip.detail}</span>}
              <small>
                {fmtElapsed(hover.clip.start)}
                {hover.clip.end === null ? ' 起，仍在进行' : ` – ${fmtElapsed(hover.clip.end)}`}
                {hover.clip.failed ? ' · 未通过' : ''}
              </small>
            </>
          )}
          {hover.link && (
            <>
              <b>{nameOf(hover.link.from)} → {hover.link.to.map(nameOf).join('、')}</b>
              <span>{hover.link.text}</span>
              <small>{fmtElapsed(hover.link.at)}</small>
            </>
          )}
        </div>
      )}
    </section>
  );
}
