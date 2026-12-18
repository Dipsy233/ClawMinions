import { useEffect, useMemo, useRef, useState } from 'react';
import { type ConvItem, type MemberStatus, type RunView, rootId } from '@claw-view';
import { Avatar, type AvatarProps } from './Avatar';
import type { DemoFollowUp } from './ChatPane';
import { Icon } from './Icons';
import { resolveMemberVisual } from '../lib/avatars';
import {
  dedupeViewItems,
  formatRoomPreviewLine,
  getAskerMemberRoomId,
  getRoomLastPreview,
} from '../lib/chatModel';
import {
  actorLabel,
  fmtElapsed,
  fmtRunCost,
  fmtTokens,
  memberStatusText,
  resolveMemberTone,
  totalViewTokens,
  type SemanticMemberTone,
  type TouchedFileEntry,
} from '../lib/format';
import {
  DEMO_CREW,
  DEMO_CONTEXT_PCT,
  DEMO_FILES,
  DEMO_GOAL,
  DEMO_LONG_DELIVERY,
  DEMO_PLAN,
  DEMO_QUESTION,
  DEMO_STATES,
  DEMO_UPDATES,
  DEMO_TIMES,
  DEMO_TOKENS,
  getDemoMessages,
  isDemoWorking,
} from '../lib/demoData';
import type { AppMode, DrawerTab, ModelProfileInfo } from '../types/bridge';

export interface LeftRailProps {
  mode: AppMode;
  view: RunView;
  profiles: ModelProfileInfo[];
  touchedFiles: TouchedFileEntry[];
  room: string;
  unreadByRoom: Record<string, number>;
  panelOpen: boolean;
  drawerTab: DrawerTab;
  selectedFilePath: string;
  demoStep: number;
  demoAnswerText: string;
  demoOpted: number;
  demoFollowUps: DemoFollowUp[];
  demoFileIdx: number;
  active: boolean;
  onSelectRoom: (room: string) => void;
  onSelectLiveFile: (path: string) => void;
  onSelectDemoFile: (idx: number) => void;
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
  liveIntent?: boolean;
  stateBadge?: string;
  activity?: string;
  asking?: boolean;
  model?: string;
  aliases?: string;
  context?: MemberContextInfo;
}

const CTX_RING_R = 6.5;
const CTX_RING_C = 2 * Math.PI * CTX_RING_R;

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
  const { percent, known, tooltip } = context;
  const level = !known || percent === 0 ? 'is-idle' : percent >= 85 ? 'is-high' : percent >= 60 ? 'is-warn' : 'is-ok';
  const offset = CTX_RING_C * (1 - (known ? percent : 0) / 100);
  return (
    <span className={`ctx-ring ${level}`} title={tooltip} aria-label={tooltip}>
      <svg className="ctx-ring-svg" viewBox="0 0 18 18" aria-hidden="true">
        <circle className="ctx-ring-track" cx="9" cy="9" r={CTX_RING_R} />
        {known && percent > 0 && (
          <circle
            className="ctx-ring-fill"
            cx="9"
            cy="9"
            r={CTX_RING_R}
            strokeDasharray={CTX_RING_C}
            strokeDashoffset={offset}
          />
        )}
      </svg>
      <span className="ctx-ring-pct">{context.label}</span>
    </span>
  );
}

function liveRooms(view: RunView, items: ConvItem[], profiles: ModelProfileInfo[]): RoomRow[] {
  const root = rootId(view);
  const peers = view.order.filter((id) => id !== root && view.members[id]);
  const question = view.status === 'waiting' ? view.question : undefined;
  const askerRoom = question && getAskerMemberRoomId(view);

  function latest(room: string, fallback: string) {
    const last = getRoomLastPreview(view, room, items);
    return {
      preview: last ? formatRoomPreviewLine(view, room, last) : fallback,
      time: last ? clock.format(last.at) : '',
    };
  }

  const rows: RoomRow[] = [{
    id: 'dm', name: '我的消息', aliases: '私聊 收件箱 给我', avatar: { kind: 'dm' },
    ...latest('dm', '发一条消息，开始协作'),
    asking: Boolean(question),
  }];
  if (question) {
    rows[0]!.preview = `${actorLabel(view, question.actorId ?? root)}：${question.text}`;
    rows[0]!.time = clock.format(question.at);
  }
  if (peers.length || items.some((item) => item.kind === 'msg')) {
    rows.push({
      id: 'team', name: '团队群聊', avatar: { kind: 'group' },
      ...latest('team', '成员已加入群聊'),
    });
  }

  // Preserve the same ordering as App's Alt+1…9 shortcuts, including the idle root.
  for (const id of [root, ...peers]) {
    const isRoot = id === root;
    const member = id ? view.members[id] : undefined;
    const room = isRoot ? 'root' : `member:${id}`;
    const visual = resolveMemberVisual(view, member, isRoot);
    const asking = room === askerRoom;
    let status = member?.status ?? 'idle';
    if (asking) status = 'waiting';
    else if (isRoot && view.status === 'completed') status = 'done';
    else if (isRoot && view.status === 'stopped') status = 'failed';
    const activity = member ? memberStatusText(view, member) : '待命';
    const tone = resolveMemberTone(view, member, asking);
    const liveIntent =
      asking ||
      tone === 'running' ||
      tone === 'peer-wait' ||
      tone === 'queued' ||
      tone === 'retry' ||
      tone === 'failed';
    const stateBadge =
      asking ? '待回复'
        : tone === 'running' ? '执行'
          : tone === 'peer-wait' ? '等待协同'
            : tone === 'queued' ? '排队'
              : tone === 'retry' ? '重试'
                : tone === 'failed' ? '异常'
                  : undefined;
    const last = latest(room, activity);
    rows.push({
      id: room,
      memberId: id ?? undefined,
      name: isRoot ? '领队' : member!.name,
      aliases: isRoot ? `orchestrator 总包 ${id ?? ''}` : id,
      avatar: { face: visual.face, cls: visual.cls, dim: visual.dimmed },
      model: member?.model,
      status,
      tone,
      liveIntent,
      stateBadge,
      asking,
      activity,
      time: asking ? clock.format(question!.at) : last.time,
      preview: asking ? question!.text : liveIntent ? activity : last.preview,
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
  const dm = [
    { preview: `你：${DEMO_GOAL}`, time: DEMO_TIMES[0] },
    { preview: `领队：${plan}`, time: DEMO_TIMES[1] },
    { preview: `领队：${plan}`, time: DEMO_TIMES[1] },
    { preview: `领队：${ask}`, time: DEMO_TIMES[3] },
    { preview: `nav：${update}`, time: '01:43' },
    { preview: `领队：${delivery}`, time: DEMO_TIMES[5] },
  ][step]!;
  const rows: RoomRow[] = [{
    id: 'dm', name: '我的消息', aliases: '私聊 收件箱 给我', avatar: { kind: 'dm' },
    ...dm,
    asking: step === 3,
  }];
  const team = messages.at(-1);
  if (team) {
    rows.push({
      id: 'team', name: '团队群聊', avatar: { kind: 'group' },
      preview: step === 3 || step === 5
        ? `领队 → 你：${step === 3 ? ask : delivery}`
        : `${crew[team[1]]!.name} → ${crew[team[2]]!.name}：${team[4]}`,
      time: step === 3 || step === 5 ? DEMO_TIMES[step] : team[3],
    });
  }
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
    rows.push({
      id: m.root ? 'root' : String(m.id), name: m.name, aliases: m.root ? 'orchestrator 总包' : undefined,
      avatar: { face: m.face, cls: m.cls },
      model: m.model, activity, asking, preview, time,
      status: working ? 'running' : waiting ? 'waiting' : step === 5 ? 'done' : 'idle',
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
      row.preview = `你：${last.text}`;
      row.time = last.t;
    }
  }
  return rows;
}

export function RailSearch({ label, query, onChange, onEnter }: {
  label: string;
  query: string;
  onChange: (query: string) => void;
  onEnter?: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="rail-search">
      <Icon name="search" />
      <input
        ref={input}
        type="search"
        aria-label={label}
        placeholder={label}
        value={query}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Escape' && query) {
            event.stopPropagation();
            event.preventDefault();
            onChange('');
          }
          if (event.key === 'Enter' && query.trim()) onEnter?.();
        }}
      />
      {query && (
        <button type="button" aria-label="清空搜索" onClick={() => { onChange(''); input.current?.focus(); }}>
          <Icon name="x" className="ico-xs" />
        </button>
      )}
    </div>
  );
}

export function LeftRail({
  mode, view, profiles, touchedFiles, room, unreadByRoom, panelOpen, drawerTab, selectedFilePath,
  demoStep, demoAnswerText, demoOpted, demoFollowUps, demoFileIdx, active: running,
  onSelectRoom, onSelectLiveFile, onSelectDemoFile, onStopMinion, onRetryMinion,
}: LeftRailProps) {
  const [query, setQuery] = useState('');
  const [filesOpen, setFilesOpen] = useState(false);
  const selected = useRef<HTMLButtonElement>(null);
  const items = useMemo(() => mode === 'live' ? dedupeViewItems(view.items) : [],
    [mode, view.items, view.items.length, view.seq]);
  const demo = mode === 'demo';
  const rows = demo ? demoRooms(demoStep, demoAnswerText, demoOpted, demoFollowUps) : liveRooms(view, items, profiles);
  const needle = query.trim().toLowerCase();
  const matches = rows.filter((row) => !needle || [row.name, row.id, row.model, row.aliases]
    .some((field) => field?.toLowerCase().includes(needle)));
  const chats = matches.filter((row) => !row.status);
  const members = matches.filter((row) => row.status);
  const workingCount = members.filter((row) => row.status === 'running' || row.status === 'retry').length;
  const files = demo ? (demoStep >= 2 ? DEMO_FILES : []) : touchedFiles;
  const elapsedMs = view.status === 'idle' ? 0 : Math.max(0,
    (running ? Date.now() : view.lastAt) - view.startedAt);
  const speedup = elapsedMs > 500 ? Math.max(1, view.modelMs / elapsedMs) : 1;
  const stats = demo ? `用时 ${DEMO_TIMES[demoStep]} · 并行 2.1x · ≈ $0.16`
    : `用时 ${fmtElapsed(elapsedMs)} · 并行 ${speedup.toFixed(1)}x · ${fmtRunCost(view)}`;

  useEffect(() => {
    if (!needle) selected.current?.scrollIntoView({ block: 'nearest' });
  }, [room, needle]);

  function open(id: string) {
    setQuery('');
    onSelectRoom(id);
  }

  function renderRoom(row: RoomRow) {
    const active = room === row.id;
    const unread = unreadByRoom[row.id] ?? 0;
    const hint = [row.name, row.model, row.activity].filter(Boolean).join(' · ');
    return (
      <button
        type="button"
        key={row.id}
        ref={active ? selected : undefined}
        className={`li ${active ? 'on' : ''} ${row.status === 'retired' ? 'gone' : ''}`}
        data-room={row.id}
        aria-current={active ? 'page' : undefined}
        title={hint.slice(0, 160)}
        onClick={() => open(row.id)}
      >
        <span className="avw">
          <span className={(demo || running) && (row.status === 'running' || row.status === 'retry') ? 'avatar-active' : ''}><Avatar {...row.avatar} /></span>
          {row.status && <span className={`status-ring ${row.status} ${row.tone ? `tone-${row.tone}` : ''}`} role="img" aria-label={row.activity} />}
        </span>
        <span className="rail-line">
          <span className="nm">{row.name}</span>
          {row.context && <ContextRing context={row.context} />}
          {!demo && row.memberId && (row.status === 'running' || row.status === 'retry' || row.status === 'queued') && onStopMinion && (
            <span
              role="button"
              tabIndex={0}
              className="rail-quick-act danger"
              title={`仅停止 ${row.name}`}
              aria-label={`仅停止 ${row.name}`}
              onClick={(e) => { e.stopPropagation(); void onStopMinion(row.memberId!); }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); void onStopMinion(row.memberId!); } }}
            >
              <Icon name="stop" className="ico-xs" />
            </span>
          )}
          {!demo && row.memberId && (row.status === 'failed' || (row.status === 'idle' && view.status === 'stopped')) && onRetryMinion && (
            <span
              role="button"
              tabIndex={0}
              className="rail-quick-act"
              title={`原地重试 ${row.name}`}
              aria-label={`原地重试 ${row.name}`}
              onClick={(e) => { e.stopPropagation(); void onRetryMinion(row.memberId!); }}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); void onRetryMinion(row.memberId!); } }}
            >
              <Icon name="refresh" className="ico-xs" />
            </span>
          )}
          {row.time && <span className="tm">{row.time}</span>}
        </span>
        <span className="rail-line">
          <span className={`pv ${row.liveIntent ? `is-live tone-${row.tone}` : ''}`}>
            {row.stateBadge ? <strong className={`tone-${row.tone ?? 'asking'}`}>{row.stateBadge}</strong> : row.asking ? <strong>待回复</strong> : null}
            {row.preview.slice(0, 150)}
          </span>
          {unread > 0 && <span className="unread" aria-label={`${unread} 条未读`}>{unread > 99 ? '99+' : unread}</span>}
        </span>
      </button>
    );
  }

  return (
    <aside className="left-rail" aria-label="会话与成员">
      <div className="rail-head">
        <RailSearch
          label="搜索会话或成员"
          query={query}
          onChange={setQuery}
          onEnter={() => { if (matches[0]) open(matches[0].id); }}
        />
      </div>
      <nav className="rail-list" aria-label="聊天列表">
        {chats.map(renderRoom)}
        {members.length > 0 && (
          <div className="grp">
            成员 <span>{members.length}</span>
            {workingCount > 0 && <em className="grp-live">{workingCount} 工作中</em>}
          </div>
        )}
        {members.map(renderRoom)}
        {!matches.length && <div className="rail-empty" role="status">没有匹配的会话或成员</div>}
      </nav>
      <div className="rail-foot">
        {files.length > 0 && (
          <>
            <button type="button" className="grp grp-btn" aria-expanded={filesOpen} onClick={() => setFilesOpen(!filesOpen)}>
              <Icon name="folder" /> 文件变更 <span>{files.length}</span>
              <Icon name={filesOpen ? 'down' : 'right'} className="ico-xs" />
            </button>
            {filesOpen && (
              <div className="rail-files">
                {files.map((file, index) => {
                  const path = 'path' in file ? file.path : `${file.dir}${file.name}`;
                  const active = panelOpen && drawerTab === 'diff' && (demo ? demoFileIdx === index : selectedFilePath === path);
                  return (
                    <button
                      key={path}
                      type="button"
                      className={`f-row ${active ? 'on' : ''}`}
                      title={path}
                      onClick={() => demo ? onSelectDemoFile(index) : onSelectLiveFile(path)}
                    >
                      <Icon name="file" className="ico-xs" />
                      <span>{file.name}</span>
                      <span className={`op ${file.op === 'A' ? 'g' : file.op === 'D' ? 'r' : 'y'}`}>{file.op}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </>
        )}
        <button type="button" className={`li ledger-link ${room === 'ledger' ? 'on' : ''}`} title={stats}
          aria-current={room === 'ledger' ? 'page' : undefined} onClick={() => open('ledger')}>
          <Icon name="chart" /> 统计账本
          <span>{demo ? DEMO_TOKENS[demoStep] : fmtTokens(totalViewTokens(view))} tokens</span>
        </button>
      </div>
    </aside>
  );
}
