import { type ReactNode, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { type ConvItem, type MemberStatus, type RunView, rootId } from '@claw-view';
import { Avatar, type AvatarProps } from './Avatar';
import type { DemoFollowUp } from './ChatPane';
import { Icon } from './Icons';
import { resolveMemberVisual } from '../lib/avatars';
import {
  getDedupedViewItems,
  formatRoomPreviewLine,
  getAskerLabel,
  getRoomLastPreview,
} from '../lib/chatModel';
import { formatDraftPreview, type RoomDrafts } from './chat/roomDrafts';
import {
  fmtTokens,
  getActiveWordConfig,
  memberActivity,
  uiTerm,
  type SemanticMemberTone,
} from '../lib/format';
import { useUserPreferences } from '../lib/preferences';
import {
  DEMO_CREW,
  DEMO_CONTEXT_PCT,
  DEMO_GOAL,
  DEMO_LONG_DELIVERY,
  DEMO_PLAN,
  DEMO_QUESTION,
  DEMO_STATES,
  DEMO_UPDATES,
  DEMO_TIMES,
  getDemoMessages,
  isDemoWorking,
} from '../lib/demoData';
import type { AppMode, ModelProfileInfo } from '../types/bridge';

export interface LeftRailProps {
  actions?: ReactNode;
  mode: AppMode;
  view: RunView;
  profiles: ModelProfileInfo[];
  room: string;
  unreadByRoom: Record<string, number>;
  roomDrafts: RoomDrafts;
  demoStep: number;
  demoAnswerText: string;
  demoOpted: number;
  demoFollowUps: DemoFollowUp[];
  onSelectRoom: (room: string) => void;
  onStopMinion?: (targetId: string) => Promise<void>;
  onRetryMinion?: (targetId: string) => Promise<void>;
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

interface MemberContextInfo {
  label: string;
  percent: number;
  known: boolean;
  tooltip: string;
}

interface RoomRow {
  id: string;
  memberId?: string;
  name: string;
  avatar: AvatarProps;
  preview: string;
  time?: string;
  status?: MemberStatus;
  tone?: SemanticMemberTone;
  stateBadge?: string;
  activity?: string;
  asking?: boolean;
  model?: string;
  context?: MemberContextInfo;
}

function resolveMemberContext(
  lastInput: number,
  model: string | undefined,
  profiles: ModelProfileInfo[],
): MemberContextInfo {
  const active = profiles.find((p) => p.active) ?? profiles[0];
  const alias = model || active?.defaultModel;
  const windowTokens = alias ? active?.models?.[alias]?.contextWindowTokens : undefined;

  if (windowTokens && windowTokens > 0) {
    const percent = Math.max(0, Math.min(100, Math.round((lastInput / windowTokens) * 100)));
    return {
      label: `${percent}%`,
      percent,
      known: true,
      tooltip: `上下文占用 ${percent}%（${fmtTokens(lastInput)} / ${fmtTokens(windowTokens)}）`,
    };
  }
  return {
    label: lastInput > 0 ? fmtTokens(lastInput) : '--',
    percent: 0,
    known: false,
    tooltip:
      lastInput > 0
        ? `当前上下文 ${fmtTokens(lastInput)}（在模型配置中填写上下文窗口可显示占比）`
        : '上下文占用未知（尚无输入用量，未配置上下文窗口）',
  };
}

function ContextRing({ context }: { context: MemberContextInfo }) {
  const { percent, known } = context;
  if (!known) return null;
  const level = percent >= 85 ? 'is-high' : percent >= 60 ? 'is-warn' : 'is-ok';
  return (
    <svg className={`ctx-ring ${level}`} viewBox="0 0 42 42" aria-hidden="true">
      <rect className="ctx-ring-track" x="1" y="1" width="40" height="40" rx="10" />
      {percent > 0 && (
        <rect className="ctx-ring-fill" x="1" y="1" width="40" height="40" rx="10"
          pathLength={100} strokeDasharray={100} strokeDashoffset={100 - percent} />
      )}
    </svg>
  );
}

function liveRooms(view: RunView, items: ConvItem[], profiles: ModelProfileInfo[]): RoomRow[] {
  const root = rootId(view);
  const peers = view.order.filter((id) => id !== root && view.members[id]);
  const question = view.status === 'waiting' ? view.question : undefined;
  const { language } = getActiveWordConfig();
  const isEn = language === 'en';
  const inboxLabel = uiTerm('inbox');
  const groupLabel = uiTerm('group');
  const rootLabel = uiTerm('root');

  function latest(room: string, fallback: string) {
    const last = getRoomLastPreview(view, room, items);
    return {
      preview: last ? formatRoomPreviewLine(view, room, last) : fallback,
      time: last ? clock.format(last.at) : '',
    };
  }

  const rows: RoomRow[] = [{
    id: 'dm',
    name: inboxLabel,
    avatar: { kind: 'dm' },
    ...latest('dm', isEn ? 'Send a message to start' : '发一条消息，开始协作'),
    asking: Boolean(question),
  }];
  if (question) {
    rows[0]!.preview = `${getAskerLabel(view) || rootLabel}：${question.text}`;
    rows[0]!.time = clock.format(question.at);
  }
  if (peers.length || items.some((item) => item.kind === 'msg')) {
    rows.push({
      id: 'team',
      name: groupLabel,
      avatar: { kind: 'group' },
      ...latest('team', isEn ? 'Members joined chat' : '成员已加入群聊'),
    });
  }

  // Preserve the same ordering as App's Alt+1…9 shortcuts, including the idle root.
  for (const id of [root, ...peers]) {
    const isRoot = id === root;
    const member = id ? view.members[id] : undefined;
    const room = isRoot ? 'root' : `member:${id}`;
    const visual = resolveMemberVisual(view, member, isRoot);
    const current = member ? memberActivity(view, member) : undefined;
    const tone = current?.tone ?? 'idle';
    const asking = tone === 'asking';
    const activity = current?.text ?? (isEn ? 'Standby' : '待命');
    const liveIntent = tone !== 'idle' && tone !== 'done' && tone !== 'retired';
    const detail = [current?.detail, current?.pending].filter(Boolean).join(' · ');
    // Last messages are useful at rest, but never label stale text as a current action.
    const last = liveIntent || detail ? undefined : latest(room, '');
    rows.push({
      id: room,
      memberId: id ?? undefined,
      name: isRoot ? rootLabel : member!.name,
      avatar: { face: visual.face, cls: visual.cls, dim: visual.dimmed },
      model: member?.model,
      status: asking ? 'waiting' : member?.status ?? 'idle',
      tone,
      stateBadge: current?.badge ?? activity,
      asking,
      activity,
      time: asking && question ? clock.format(question.at) : last?.time,
      preview: asking && question ? question.text : detail || last?.preview || '',
      context: resolveMemberContext(member?.usage.lastInput ?? 0, member?.model, profiles),
    });
  }
  return rows;
}

function demoRooms(step: number, answer: string, opted: number, followUps: DemoFollowUp[]): RoomRow[] {
  const crew = DEMO_CREW.slice(0, step === 0 ? 1 : DEMO_CREW.length);
  const messages = getDemoMessages(step, answer);
  const ask = DEMO_QUESTION;
  const plan = DEMO_PLAN;
  const update = DEMO_UPDATES[opted];
  const delivery = DEMO_LONG_DELIVERY.split('\n', 1)[0]!;
  const inboxLabel = uiTerm('inbox');
  const groupLabel = uiTerm('group');
  const rootLabel = uiTerm('root');
  const youLabel = uiTerm('you');
  const dm = [
    { preview: `${youLabel}：${DEMO_GOAL}`, time: DEMO_TIMES[0] },
    { preview: `${rootLabel}：${plan}`, time: DEMO_TIMES[1] },
    { preview: `${rootLabel}：${plan}`, time: DEMO_TIMES[1] },
    { preview: `${rootLabel}：${ask}`, time: DEMO_TIMES[3] },
    { preview: `nav：${update}`, time: '01:43' },
    { preview: `${rootLabel}：${delivery}`, time: DEMO_TIMES[5] },
  ][step]!;
  const rows: RoomRow[] = [{
    id: 'dm',
    name: inboxLabel,
    avatar: { kind: 'dm' },
    ...dm,
    asking: step === 3,
  }];
  const team = messages.at(-1);
  if (team) {
    rows.push({
      id: 'team',
      name: groupLabel,
      avatar: { kind: 'group' },
      preview: step === 3 || step === 5
        ? `${rootLabel} → ${youLabel}：${step === 3 ? ask : delivery}`
        : `${crew[team[1]]!.name} → ${crew[team[2]]!.name}：${team[4]}`,
      time: step === 3 || step === 5 ? DEMO_TIMES[step] : team[3],
    });
  }
  const dummyDemoView = { runId: 'demo', order: crew.map((c) => String(c.id)) } as unknown as RunView;
  for (const m of crew) {
    const last = messages.findLast((msg) => msg[1] === m.id || msg[2] === m.id);
    const working = isDemoWorking(step, m.id);
    const asking = m.root && step === 3;
    const waiting = asking || (step === 3 && m.id === 2);
    const activity = DEMO_STATES[m.id]![step]!;
    let preview = activity;
    let time = last?.[3];
    if (m.root && (asking || step === 5)) {
      preview = asking ? ask : delivery;
      time = DEMO_TIMES[step];
    } else if (last) {
      preview = last[1] === m.id
        ? `→ ${crew[last[2]]!.name}：${last[4]}`
        : `${crew[last[1]]!.name}：${last[4]}`;
    }
    const demoPct = DEMO_CONTEXT_PCT[m.id]?.[step] ?? 0;
    const demoUsed = Math.round((demoPct / 100) * 128_000);
    const status: MemberStatus = working ? 'running' : waiting ? 'waiting' : step === 5 ? 'done' : 'idle';
    const vis = resolveMemberVisual(
      dummyDemoView,
      { id: String(m.id), status } as unknown as RunView['members'][string],
      Boolean(m.root),
    );
    rows.push({
      id: m.root ? 'root' : String(m.id),
      name: m.root ? rootLabel : m.name,
      avatar: { face: vis.face, cls: m.cls },
      model: m.model,
      activity,
      asking,
      preview: preview === activity ? '' : preview,
      time,
      status,
      tone: asking ? 'asking' : status,
      stateBadge: activity,
      context: {
        label: `${demoPct}%`,
        percent: demoPct,
        known: true,
        tooltip: `上下文占用 ${demoPct}%（${fmtTokens(demoUsed)} / 128k）`,
      },
    });
  }
  for (const row of rows) {
    if (row.asking) continue;
    const last = followUps.findLast((msg) => row.id === 'dm' || row.id === 'team' ||
      msg.room === row.id || (msg.toIdx === 0 ? 'root' : String(msg.toIdx)) === row.id);
    if (last && last.t >= (row.time ?? '')) {
      row.preview = `${youLabel}：${last.text}`;
      row.time = last.t;
    }
  }
  return rows;
}

interface RoomHint {
  id: string;
  left: number;
  top: number;
}

function RoomEntry({ row, rail, sidebar, hint, onHint }: {
  row: RoomRow;
  rail: LeftRailProps;
  sidebar: boolean;
  hint?: RoomHint;
  onHint: (hint?: RoomHint) => void;
}) {
  const selected = rail.room === row.id;
  const isEn = getActiveWordConfig().language === 'en';
  // Subscribe only to inactive drafts. Typing in the current room should not redraw the bar.
  const drafts = selected ? undefined : rail.roomDrafts;
  const subscribe = useCallback((notify: () => void) =>
    drafts?.subscribe(row.id, notify) ?? (() => {}), [drafts, row.id]);
  const preview = () => formatDraftPreview(drafts?.get(row.id), isEn);
  const draft = useSyncExternalStore(subscribe, preview, preview);
  const draftTag = isEn ? '[Draft]' : '[草稿]';
  const unread = rail.unreadByRoom[row.id] ?? 0;
  const badge = row.stateBadge ?? (row.asking ? (isEn ? 'Awaiting you' : '待你回复') : '');
  const label = [row.name, row.activity || badge, unread && (isEn ? `${unread} unread` : `${unread} 条未读`), draft && draftTag];
  const memberId = row.memberId;
  const stopping = row.status === 'running' || row.status === 'retry' || row.status === 'queued';
  const action = rail.mode !== 'demo' && memberId && !row.asking && row.status !== 'retired'
    ? stopping ? rail.onStopMinion : rail.view.members[memberId]?.retryable ? rail.onRetryMinion : undefined
    : undefined;
  const actionLabel = `${stopping ? '仅停止' : '原地重试'} ${row.name}`;
  const tipId = useId();
  const tooltip = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (!sidebar || !hint) return;
    const top = Math.max(8, Math.min(hint.top, innerHeight - tooltip.current!.offsetHeight - 8));
    if (top !== hint.top) onHint({ ...hint, top });
  }, [sidebar, hint, onHint]);
  const showHint = (button: HTMLButtonElement) => {
    const { left, bottom } = button.getBoundingClientRect();
    onHint({ id: row.id, left, top: bottom + 6 });
  };

  return (
    <div className="rail-entry">
      <button
        type="button"
        className={`crew-room ${selected ? 'on' : ''} ${row.status === 'retired' ? 'gone' : ''}`}
        data-room={row.id}
        aria-current={selected ? 'page' : undefined}
        aria-label={label.filter(Boolean).join(' · ')}
        aria-describedby={hint ? tipId : undefined}
        onMouseEnter={(e) => showHint(e.currentTarget)}
        onMouseLeave={() => onHint()}
        onFocus={(e) => showHint(e.currentTarget)}
        onBlur={() => onHint()}
        onKeyDown={(e) => { if (e.key === 'Escape') onHint(); }}
        onClick={() => { onHint(); rail.onSelectRoom(row.id); }}
      >
        <span className="avw">
          <Avatar {...row.avatar} />
          {row.context && <ContextRing context={row.context} />}
          {row.status && <span className={`member-dot status-ring tone-${row.tone}`} aria-hidden="true" />}
          {draft && <span className="crew-draft" aria-hidden="true" />}
          {!sidebar && unread > 0 && <span className="unread" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
        </span>
        <span className="nm">{row.name}</span>
        {sidebar && <>
          <span className="sidebar-meta">
            {row.context && <span title={row.context.tooltip}>{row.context.label}</span>}
            {row.time && <time>{row.time}</time>}
          </span>
          <span className="sidebar-line">
            <span className="sidebar-preview">
              {badge && <strong className={`tone-${row.tone ?? 'asking'}`}>{badge}</strong>}
              {draft ? <><strong className="draft-tag">{draftTag}</strong>{draft}</> : row.preview.slice(0, 150)}
            </span>
            {unread > 0 && <span className="unread" aria-hidden="true">{unread > 99 ? '99+' : unread}</span>}
          </span>
        </>}
        <span ref={tooltip} id={tipId} role="tooltip" className="crew-tip" hidden={!hint}
          style={hint && { top: hint.top, left: `clamp(8px, ${hint.left}px, 100vw - var(--tip-width) - 8px)` }}>
          <span className="crew-tip-name">{row.name}{row.time && <time>{row.time}</time>}</span>
          <span className="pv">
            {badge && <strong className={`tone-${row.tone ?? 'asking'}`}>
              {row.status && (isEn ? 'Status: ' : '当前状态：')}{badge}
            </strong>}
            {draft ? <><strong className="draft-tag">{draftTag}</strong>{draft}</> : row.preview.slice(0, 150)}
          </span>
          {(row.model || row.context) && (
            <span className="crew-tip-meta">
              {row.model && <span>{row.model}</span>}
              {row.context && (
                <span aria-label={row.context.tooltip}>
                  {isEn ? 'Context ' : '上下文 '}<span className="ctx-ring-pct">{row.context.label}</span>
                </span>
              )}
            </span>
          )}
        </span>
      </button>
      {action && memberId && (
        <button
          type="button"
          className={`rail-quick-act ${stopping ? 'danger' : ''}`}
          title={actionLabel}
          aria-label={actionLabel}
          onClick={() => void action(memberId)}
        >
          <Icon name={stopping ? 'stop' : 'refresh'} className="ico-xs" />
        </button>
      )}
    </div>
  );
}

// Keep pointer movement local: opening a hint must not recompute room histories.
function RoomList({ rows, rail, sidebar }: { rows: RoomRow[]; rail: LeftRailProps; sidebar: boolean }) {
  const [hint, setHint] = useState<RoomHint>();
  const list = useRef<HTMLElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const nav = list.current!;
    const reveal = () => {
      setHint(undefined);
      const current = nav.querySelector('.crew-room[aria-current]');
      current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    reveal();
    // Both layout changes and room names can resize the scrolling list.
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    observer.observe(strip.current!);
    return () => observer.disconnect();
  }, [rail.room, sidebar]);

  return (
    <nav className="rail-list" ref={list} aria-label="聊天列表"
      onScroll={() => setHint(undefined)}
      onWheel={(event) => {
        if (!sidebar && !event.ctrlKey && !event.shiftKey && !event.deltaX) {
          event.currentTarget.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
        }
      }}>
      <div className="crew-strip" ref={strip}>
        {rows.map((row) => (
          <RoomEntry key={row.id} row={row} rail={rail} sidebar={sidebar} hint={hint?.id === row.id ? hint : undefined} onHint={setHint} />
        ))}
      </div>
    </nav>
  );
}

export function LeftRail(props: LeftRailProps) {
  const { preferences } = useUserPreferences();
  const navigation = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  useLayoutEffect(() => {
    // Observe the whole lane, not the conversation narrowed by this sidebar.
    const lane = navigation.current!.parentElement!;
    const measure = () => setWide(lane.clientWidth >= 700);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(lane);
    return () => observer.disconnect();
  }, []);
  const sidebar = preferences.memberListPosition === 'sidebar' && wide;
  const { mode, view, profiles, demoStep, demoAnswerText, demoOpted, demoFollowUps, actions } = props;
  const items = useMemo(
    () => (mode === 'live' ? getDedupedViewItems(view) : []),
    [mode, view.items, view.items.length, view.seq],
  );
  const rows = mode === 'demo'
    ? demoRooms(demoStep, demoAnswerText, demoOpted, demoFollowUps)
    : liveRooms(view, items, profiles);

  return (
    <div className={`room-navigation${sidebar ? ' with-member-sidebar' : ''}`} ref={navigation}>
      <aside className={`left-rail ${sidebar ? 'member-sidebar' : 'team-bar'}`} aria-label="会话与成员">
        <RoomList rows={rows} rail={props} sidebar={sidebar} />
      </aside>
      {actions && <div className="team-bar-actions">{actions}</div>}
    </div>
  );
}
