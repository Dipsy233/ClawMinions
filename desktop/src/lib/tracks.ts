import { getAskerIds, rootId, type ConvItem, type RunView } from '@claw-view';
import { resolveMemberVisual } from './avatars';
import { memberToRoomId } from './chatModel';
import { actorLabel, memberActivity, resolveMemberTone } from './format';
import { classifyTool } from './toolPresentation';

/**
 * Track score: one run laid out by member and time (milliseconds since the run started).
 *
 * The live run and the offline demo both project onto this shape; the track stage renders nothing
 * else and knows neither of them.
 */
export interface TrackClip {
  id: string;
  kind: 'think' | 'tool' | 'edit';
  start: number;
  /** `null` while the work is still running. */
  end: number | null;
  label: string;
  detail?: string;
  failed?: boolean;
  /** Path of the file this clip wrote. */
  file?: string;
}

export type LaneState = 'working' | 'asking' | 'waiting' | 'failed' | 'done' | 'idle';

export interface TrackLane {
  id: string;
  room: string;
  name: string;
  color: string;
  face: string;
  cls: string;
  /** When the member joined. */
  since: number;
  state: LaneState;
  activity: string;
  clips: TrackClip[];
}

export interface TrackLink {
  id: string;
  at: number;
  /** Lane id, or `'user'`. */
  from: string;
  to: string[];
  text: string;
  kind: 'message' | 'ask' | 'answer' | 'deliver';
}

export interface Score {
  lanes: TrackLane[];
  links: TrackLink[];
  /** How far the run has been recorded. */
  end: number;
  /** Time the ruler covers when it is known up front. */
  span?: number;
  /** The run is stopped here until the user answers. */
  hold?: { at: number; from: string };
}

/** Messaging and waiting already show as links and gaps; a clip would say it twice. */
const SILENT_TOOLS = new Set(['send', 'wait', 'sleep', 'ask_user', 'members']);
const bareTool = (name: string) => name.replace(/^(?:workspace|org)\./, '');
const fileName = (path: string) => path.split(/[\\/]/).at(-1) || path;

function toolClip(name: string, target: string | undefined): Pick<TrackClip, 'kind' | 'label' | 'detail' | 'file'> {
  const tool = classifyTool(name);
  const path = target && !/\s/.test(target) ? target.replace(/:\d+(?:-\d+)?$/, '') : undefined;
  return {
    kind: tool.isFileEdit ? 'edit' : 'tool',
    label: tool.isShell ? target || tool.label : path ? fileName(path) : tool.label,
    detail: target ? `${tool.label} · ${target}` : tool.label,
    file: tool.isFileEdit ? path : undefined,
  };
}

const STATE_BY_TONE: Record<ReturnType<typeof resolveMemberTone>, LaneState> = {
  running: 'working', queued: 'waiting', retry: 'waiting', asking: 'asking', waiting: 'waiting',
  'peer-wait': 'waiting', failed: 'failed', done: 'done', retired: 'done', idle: 'idle',
};

function itemLink(item: ConvItem, root: string | undefined): Omit<TrackLink, 'id' | 'at' | 'text'> | undefined {
  switch (item.kind) {
    case 'user': return root ? { from: 'user', to: [item.to ?? root], kind: 'answer' } : undefined;
    case 'msg': return item.from && item.to ? { from: item.from, to: [item.to], kind: item.to === 'user' ? 'deliver' : 'message' } : undefined;
    case 'ask': return item.from ? { from: item.from, to: ['user'], kind: 'ask' } : undefined;
    case 'notify':
    case 'deliver': return item.from ? { from: item.from, to: ['user'], kind: 'deliver' } : undefined;
    default: return undefined;
  }
}

/** Project the live run view. `now` is epoch milliseconds; a stopped run ends at its last event. */
export function liveScore(view: RunView, now: number): Score {
  const root = rootId(view);
  const since = (at: number) => Math.max(0, at - view.startedAt);
  const end = view.order.length ? since(view.status === 'running' ? Math.max(now, view.lastAt) : view.lastAt || view.startedAt) : 0;

  const targets = new Map<string, ConvItem>();
  const running = new Map<string, ConvItem[]>();
  const links: TrackLink[] = [];
  for (const item of view.items) {
    if ((item.kind === 'act' || item.kind === 'think') && item.from) {
      if (item.status === 'running') running.set(item.from, [...(running.get(item.from) ?? []), item]);
      else targets.set(`${item.from}|${item.kind}|${since(item.at)}`, item);
      continue;
    }
    const link = itemLink(item, root);
    if (!link) continue;
    const at = since(item.at);
    const previous = links.at(-1);
    // One message to several members arrives as one item per recipient.
    if (previous && previous.at === at && previous.from === link.from && previous.text === item.text) previous.to.push(...link.to);
    else links.push({ ...link, id: `link-${item.seq}`, at, text: item.text });
  }

  const lanes = view.order.flatMap((id): TrackLane[] => {
    const member = view.members[id];
    if (!member) return [];
    const visual = resolveMemberVisual(view, member, id === root);
    const clips = member.spans.flatMap((span, index): TrackClip[] => {
      if (span.kind === 'wake' || (span.kind === 'tool' && SILENT_TOOLS.has(bareTool(span.label)))) return [];
      const item = targets.get(`${id}|${span.kind === 'tool' ? 'act' : 'think'}|${span.endMs}`);
      const body = span.kind === 'tool'
        ? toolClip(span.label, item?.toolTarget)
        : { kind: 'think' as const, label: '思考', detail: item?.text.trim().split('\n', 1)[0] };
      return [{ ...body, id: `${id}-${index}`, start: span.startMs, end: span.endMs, failed: span.failed }];
    });
    const active = running.get(id) ?? [];
    if (view.status === 'running') {
      for (const item of active) {
        if (item.kind === 'act' && SILENT_TOOLS.has(bareTool(item.toolName ?? ''))) continue;
        const body = item.kind === 'act'
          ? toolClip(item.toolName ?? '', item.toolTarget)
          : { kind: 'think' as const, label: '思考', detail: member.liveThink };
        clips.push({ ...body, id: `${id}-run-${item.seq}`, start: since(item.startedAt ?? item.at), end: null });
      }
      // Requests without streaming detail still belong on the track.
      if (!active.length && member.status === 'running' && view.activeWakes[id] !== undefined) {
        clips.push({ id: `${id}-wake`, kind: 'think', label: '思考', start: Math.max(view.activeWakes[id]!, clips.at(-1)?.end ?? 0), end: null });
      }
    }
    return [{
      id,
      room: memberToRoomId(id, root) ?? 'root',
      name: actorLabel(view, id),
      color: visual.color,
      face: visual.face,
      cls: visual.cls,
      since: member.spans[0]?.startMs ?? clips[0]?.start ?? end,
      state: STATE_BY_TONE[resolveMemberTone(view, member)],
      activity: memberActivity(view, member).text,
      clips,
    }];
  });

  const asker = view.status === 'waiting' ? getAskerIds(view)[0] ?? (view.question ? root : undefined) : undefined;
  return { lanes, links, end, hold: asker && view.question ? { at: end, from: asker } : undefined };
}

/** Join neighbouring clips of one kind that would be thinner than a pixel apart. */
export function mergeClips(clips: TrackClip[], resolution: number): TrackClip[] {
  const out: TrackClip[] = [];
  for (const clip of clips) {
    const last = out.at(-1);
    const small = last?.end != null && clip.end !== null && clip.end - last.start < resolution * 6;
    if (last && small && !last.failed && !clip.failed && clip.start - last.end! < resolution) {
      out[out.length - 1] = { ...last, end: Math.max(last.end!, clip.end!), kind: clip.kind === 'edit' ? 'edit' : last.kind, file: clip.file ?? last.file };
    } else out.push(clip);
  }
  return out;
}

const SECOND = 1000;
/** Nobody works for longer than this: shorten the stretch instead of drawing it to scale. */
const LONG_GAP = 40 * SECOND;
const SHORT_GAP = 8 * SECOND;
const TICKS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 14400].map((s) => s * SECOND);

export interface TimeScale {
  /** Milliseconds -> 0..1 across the lanes. */
  x: (ms: number) => number;
  /** 0..1 -> milliseconds. */
  ms: (x: number) => number;
  /** Shortened stretches, by position. */
  breaks: Array<{ x: number; ms: number }>;
  /** Milliseconds drawn, after shortening. */
  length: number;
}

export function timeScale(score: Score): TimeScale {
  const busy: Array<[number, number]> = [
    ...score.lanes.flatMap((lane) => lane.clips.map((clip): [number, number] => [clip.start, clip.end ?? score.end])),
    ...score.links.map((link): [number, number] => [link.at, link.at]),
    [score.end, score.end],
  ];
  busy.sort((a, b) => a[0] - b[0]);
  const gaps: Array<{ from: number; to: number }> = [];
  let reached = 0;
  for (const [from, to] of busy) {
    if (!score.span && from - reached > LONG_GAP) gaps.push({ from: reached, to: from });
    reached = Math.max(reached, to);
  }
  const drawn = (ms: number) => {
    let cut = 0;
    for (const gap of gaps) {
      if (ms <= gap.from) break;
      const inside = Math.min(ms, gap.to) - gap.from;
      cut += inside * (1 - SHORT_GAP / (gap.to - gap.from));
    }
    return ms - cut;
  };
  // While recording, leave room ahead and widen in steps so clips do not slide on every frame.
  const recorded = drawn(score.end);
  const ahead = score.hold ? 1.24 : 1.04;
  let length = score.span ?? 30 * SECOND;
  while (!score.span && length < recorded * ahead) length *= 1.5;
  return {
    x: (ms) => Math.min(1, drawn(ms) / length),
    ms: (x) => {
      let left = Math.max(0, Math.min(1, x)) * length;
      for (const gap of gaps) {
        const start = drawn(gap.from);
        if (left <= start) return left + gap.from - start;
        if (left < start + SHORT_GAP) return gap.from + ((left - start) / SHORT_GAP) * (gap.to - gap.from);
      }
      const last = gaps.at(-1);
      if (last) left += last.to - drawn(last.to);
      return left;
    },
    breaks: gaps.map((gap) => ({ x: (drawn(gap.from) + SHORT_GAP / 2) / length, ms: gap.to - gap.from })),
    length,
  };
}

/** Ruler marks at least `minGap` (0..1) apart, skipping shortened stretches. */
export function rulerTicks(scale: TimeScale, minGap: number): Array<{ ms: number; x: number }> {
  const step = TICKS.find((tick) => tick / scale.length >= minGap) ?? TICKS.at(-1)!;
  const out: Array<{ ms: number; x: number }> = [];
  for (let ms = 0; ms <= scale.ms(1); ms += step) {
    const x = scale.x(ms);
    if (!out.length || x - out.at(-1)!.x >= minGap * 0.98) out.push({ ms, x });
  }
  return out;
}
