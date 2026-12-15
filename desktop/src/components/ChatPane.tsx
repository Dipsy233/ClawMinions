import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConvItem, Member, RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Avatar } from './Avatar';
import { ChatBubble } from './ChatBubble';
import {
  CollapsibleTrace,
  extractFirstLine,
  extractLatestLine,
} from './CollapsibleTrace';
import { Icon } from './Icons';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import {
  buildRoomFeed,
  getAskerMemberRoomId,
  isPeerMessageInMemberRoom,
  memberToRoomId,
  resolveRoomMemberId,
  type FeedEntry,
} from '../lib/chatModel';
import { AnswerComposer, ChatComposer, type ComposerHandle, type Draft, type Recipient } from './ChatComposer';
import {
  actorLabel,
  extractQuestionChoices,
  memberStatusText,
  renderPhrase,
  type TouchedFileEntry,
} from '../lib/format';
import {
  DEMO_CHOICES,
  DEMO_CREW,
  DEMO_GOAL,
  DEMO_LONG_DELIVERY,
  DEMO_MAIN_TRACES,
  DEMO_MEMBER_LOGS,
  DEMO_PLAN,
  DEMO_QUESTION,
  DEMO_STATES,
  DEMO_UPDATES,
  getDemoLiveDockTraces,
  getDemoMessages,
  isDemoWorking,
  type DemoTraceItem,
} from '../lib/demoData';
import type {
  AppMode,
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

export interface DemoFollowUp {
  t: string;
  text: string;
  room: string;
  toIdx?: number;
}

export interface ChatPaneProps {
  mode: AppMode;
  view: RunView;
  room: string;
  touchedFiles: TouchedFileEntry[];
  frame: number;
  nowMs: number;
  workspacePath: string;
  profiles: ModelProfileInfo[];
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  tauriAvailable: boolean;
  bridgeError?: string | null;
  onReconnectBridge?: () => void;
  // Demo state
  demoStep: number;
  demoOption: number;
  demoOpted: number;
  demoDraft: string;
  demoAnswerText: string;
  demoFollowUps: DemoFollowUp[];
  // Handlers
  onSelectRoom: (room: string) => void;
  onOpenLiveFile: (path: string) => void;
  onOpenDemoFile: (idx: number) => void;
  onOpenPreview: () => void;
  onSelectDemoOption: (idx: number) => void;
  onChangeDemoDraft: (v: string) => void;
  onSubmitDemoAnswer: () => void;
  onSubmitDemoFollowUp: (text: string, targetRoom: string, toIdx?: number) => void;
  // Live handlers
  onSubmitLiveInput: (text: string, targetId?: string) => Promise<boolean>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
  onReplyLiveQuestion: (answer: string) => Promise<boolean>;
  onStopLiveRun: () => Promise<void>;
  onResumeRun: (runIdOrDir: string) => Promise<void>;
  onOpenModal: (modal: 'models' | 'runs' | 'resources' | 'budget') => void;
  onSwitchMode: (mode: AppMode) => void;
}
function isFileEditTool(item: ConvItem): boolean {
  const n = (item.toolName || '').replace(/^workspace\./, '');
  if (n === 'write' || n === 'edit') return true;
  return /^(?:workspace\.)?(?:write|edit)\b/.test(item.text);
}

function extractEditedFilePath(item: ConvItem): string | undefined {
  if (!isFileEditTool(item)) return undefined;
  if (item.toolTarget) {
    const clean = item.toolTarget.split(':')[0]?.trim();
    if (clean && !clean.includes(' ')) return clean;
  }
  const m = item.text.match(/^(?:workspace\.)?(?:write|edit)\s+([^\s:]+)/);
  return m?.[1];
}

function canGroupLiveBubbles(prev: FeedEntry | undefined, curr: ConvItem): boolean {
  if (!prev || prev.kind !== 'item') return false;
  const p = prev.item;
  if (p.kind !== curr.kind) return false;
  if (curr.kind !== 'msg' && curr.kind !== 'user' && curr.kind !== 'notify') return false;
  if (p.from !== curr.from || p.to !== curr.to) return false;
  return Math.abs(curr.at - p.at) <= 120_000;
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

interface RoomMember {
  id: string;
  name: string;
  room: string;
  working: boolean;
  retired?: boolean;
}

interface Conversation {
  name: string;
  subtitle: string;
  avatar: React.ReactNode;
  members: RoomMember[];
  profile?: React.ReactNode;
  pending?: string;
  answering: boolean;
  count: number;
  content: React.ReactNode;
  feedback?: React.ReactNode;
  composer: React.ReactNode;
}

export function ChatPane(props: ChatPaneProps) {
  // Keep unsent text in memory. The same member ID can occur in unrelated runs.
  const [drafts] = useState(() => new Map<string, Draft>());
  const session = props.mode === 'demo' ? 'demo' : [props.workspacePath, props.view.runId];
  const key = JSON.stringify([session, props.room]);
  return <ChatRoom key={key} {...props} drafts={drafts} draftKey={key} />;
}

function ChatRoom(props: ChatPaneProps & { drafts: Map<string, Draft>; draftKey: string }) {
  const {
    mode,
    view,
    room,
    touchedFiles,
    frame,
    nowMs,
    workspacePath,
    profiles,
    recentRuns,
    limits,
    resources,
    pluginCommands,
    tauriAvailable,
    bridgeError,
    onReconnectBridge,
    demoStep,
    demoOption,
    demoOpted,
    demoDraft,
    demoAnswerText,
    demoFollowUps,
    onSelectRoom,
    onOpenLiveFile,
    onOpenDemoFile,
    onOpenPreview,
    onSelectDemoOption,
    onChangeDemoDraft,
    onSubmitDemoAnswer,
    onSubmitDemoFollowUp,
    onSubmitLiveInput,
    onRunSlashCommand,
    onReplyLiveQuestion,
    onStopLiveRun,
    onResumeRun,
    onOpenModal,
    onSwitchMode,
  } = props;

  const { drafts, draftKey } = props;
  const feedRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [tracesEnabled, setTracesEnabled] = useState(true);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [teamMemberFilter, setTeamMemberFilter] = useState<string>('');
  const [profileExpanded, setProfileExpanded] = useState(false);
  const showTraces = tracesEnabled || Boolean(searchQuery.trim());
  const [baseline] = useState(view.items.at(-1)?.seq ?? -1);
  const [expandedTraces, setExpandedTraces] = useState<Record<string, boolean>>({});
  const rId = rootId(view);

  // Normalize rooms
  const safeDemoRoom =
    room === 'dm' ||
    room === 'root' ||
    (room === 'team' && demoStep >= 1) ||
    (demoStep >= 1 && ['1', '2', '3'].includes(room))
      ? room
      : 'dm';

  const activeMemberId = resolveRoomMemberId(room, rId);
  const activeMember: Member | undefined = activeMemberId ? view.members[activeMemberId] : undefined;
  const safeLiveRoom =
    room === 'dm' || room === 'team' || room === 'root' || (room.startsWith('member:') && activeMember)
      ? room
      : 'dm';

  const activeRoom = mode === 'demo' ? safeDemoRoom : safeLiveRoom;
  const inbox = activeRoom === 'dm';
  const group = activeRoom === 'team';

  // Mention options for current mode
  const allMentionOptions: Recipient[] = useMemo(() => {
    if (mode === 'demo') {
      const visible = demoStep >= 1 ? DEMO_CREW : [DEMO_CREW[0]!];
      return visible.map((m) => ({
        id: String(m.id),
        label: m.name,
        color: m.color,
        face: m.face,
        cls: m.cls,
        desc: m.role,
        aliases: m.id === 0 ? ['领队', 'orchestrator', 'root', '0'] : [m.name, String(m.id)],
      }));
    }
    const members = view.order
      .map((id) => view.members[id])
      .filter((m): m is Member => Boolean(m && m.status !== 'retired'));
    if (members.length === 0) {
      const rootVisFallback = resolveMemberVisual(view, undefined, true, frame);
      return [
        {
          id: '__root__',
          label: '领队',
          color: rootVisFallback.color,
          face: rootVisFallback.face,
          cls: rootVisFallback.cls,
          desc: '统筹协调与交付',
          aliases: ['领队', 'root', 'orchestrator'],
        },
      ];
    }
    return members.map((m) => {
      const isRoot = m.id === rId;
      const vis = resolveMemberVisual(view, m, isRoot, frame);
      const label = actorLabel(view, m.id);
      const aliases = isRoot ? ['领队', m.name, m.id, 'root', 'orchestrator'] : [m.name, m.id];
      return {
        id: m.id,
        label,
        color: vis.color,
        face: vis.face,
        cls: vis.cls,
        desc: isRoot ? '统筹协调与交付' : memberStatusText(view, m),
        aliases,
      };
    });
  }, [mode, demoStep, view, view.order.length, view.seq, rId, frame]);

  // Ctrl+F / Cmd+F opens in-room message search
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        if (room === 'ledger' || document.querySelector('.modal-backdrop')) return;
        e.preventDefault();
        setSearchOpen(true);
        window.requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [room]);

  const liveFeedEntries = useMemo(() => {
    if (mode !== 'live' || room === 'ledger') return [];
    return buildRoomFeed(view, safeLiveRoom, {
      showTraces: safeLiveRoom === 'dm' ? false : showTraces,
      memberFilter: safeLiveRoom === 'team' ? teamMemberFilter : '',
      searchQuery,
    });
  }, [mode, room, view, view.items.length, view.seq, safeLiveRoom, showTraces, teamMemberFilter, searchQuery]);

  const toggleTrace = (key: string) => {
    setExpandedTraces((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const pinned = useRef(true);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const count = mode === 'demo' ? demoStep + demoFollowUps.length : liveFeedEntries.length;
  const previousCount = useRef(count);
  const last = view.items.at(-1);

  function scrollToBottom() {
    const feed = feedRef.current;
    if (!feed) return;
    feed.scrollTop = feed.scrollHeight;
    pinned.current = true;
    setAway(false);
    setUnread(0);
  }

  function handleScroll() {
    const el = feedRef.current!;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
    setAway(!pinned.current);
    if (pinned.current) setUnread(0);
  }

  useLayoutEffect(() => {
    if (room === 'ledger') return;
    previousCount.current = count;
    scrollToBottom();
  }, [showTraces, teamMemberFilter, searchQuery]);

  useLayoutEffect(() => {
    if (room === 'ledger') return;
    const added = count - previousCount.current;
    previousCount.current = count;
    if (pinned.current) scrollToBottom();
    else if (added > 0) setUnread((n) => n + added);
  }, [count, last?.seq, last?.text.length]);

  // Follow a growing editor or a narrower chat pane only when already at the end.
  useLayoutEffect(() => {
    if (room === 'ledger') return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) scrollToBottom();
      else handleScroll();
    });
    observer.observe(feedRef.current!);
    return () => observer.disconnect();
  }, []);

  const messageComposer = (defaultTarget: string, placeholder?: string) => (
    <ChatComposer
      ref={composerRef}
      draft={drafts.get(draftKey)}
      onDraft={(draft) => {
        if (!draft.text && !draft.targetId) drafts.delete(draftKey);
        else drafts.set(draftKey, draft);
      }}
      context={{ profiles, recentRuns, limits, resources, pluginCommands }}
      recipients={inbox || group ? allMentionOptions : undefined}
      defaultTarget={defaultTarget}
      placeholder={placeholder}
      commandsOnly={mode === 'live' && !tauriAvailable}
      onCommand={onRunSlashCommand}
      onSend={async (text, target) => {
        scrollToBottom();
        if (mode === 'demo') {
          onSubmitDemoFollowUp(text, activeRoom, Number(target));
          return true;
        }
        return onSubmitLiveInput(text, target === rId || target === '__root__' ? undefined : target);
      }}
      onStop={mode === 'live' && view.status === 'running' ? onStopLiveRun : undefined}
    />
  );

  function closeSearch() {
    setSearchQuery('');
    setSearchOpen(false);
  }

  function renderConversation(data: Conversation) {
    const { members, name, subtitle, profile, pending, answering } = data;
    const filtered = members.find((m) => m.id === teamMemberFilter);
    const workers = members.filter((m) => m.working);
    const hasActivity = inbox && workers.length > 0 && !pending;
    const status = hasActivity ? `${workers.map((m) => m.name).join('、')} 正在工作` : subtitle;
    return (
      <section id="chat" aria-label={name}>
        <div className="pane-head">
          {!inbox && (
            <button className="back-btn" title="返回我的消息" onClick={() => onSelectRoom('dm')}>
              <Icon name="back" />
            </button>
          )}
          {data.avatar}
          <div className="chat-title">
            <strong className="name" title={name}>{name}</strong>
            {hasActivity ? (
              <button type="button" className="team-activity-bar" title={`${status}，点击查看`}
                onClick={() => onSelectRoom(members.length > 1 ? 'team' : 'root')}>
                <span className="team-chip-dot working" />
                <span className="meta">{status}</span><Icon name="right" className="ico-xs" />
              </button>
            ) : <span className="meta" title={status}>{status}</span>}
          </div>
          <div className="pane-head-actions">
            {profile && (
              <button type="button" className={`pane-tool-btn ${profileExpanded ? 'on' : ''}`}
                title="成员资料" aria-expanded={profileExpanded} onClick={() => setProfileExpanded(!profileExpanded)}>
                <Icon name="user" /><span>资料</span>
              </button>
            )}
            {!inbox && (
              <button type="button" className={`pane-tool-btn ${tracesEnabled ? 'on' : ''}`}
                title="显示或隐藏思考与工具调用" aria-pressed={tracesEnabled} onClick={() => setTracesEnabled(!tracesEnabled)}>
                <Icon name="terminal" /><span>过程</span>
              </button>
            )}
            <button type="button" className={`pane-tool-btn ${searchOpen ? 'on' : ''}`}
              title="搜索聊天记录 (Ctrl+F)" aria-expanded={searchOpen}
              onClick={() => searchOpen ? closeSearch() : setSearchOpen(true)}>
              <Icon name="search" />
            </button>
          </div>
        </div>
        {profileExpanded && <div className="profile-detail">{profile}</div>}
        {group && members.length > 0 && (
          <div className="team-members-strip" aria-label="按成员筛选消息">
            <button type="button" className={`team-chip ${!filtered ? 'on' : ''}`}
              aria-pressed={!filtered} onClick={() => setTeamMemberFilter('')}>全部</button>
            {members.map((m) => (
              <button type="button" key={m.id} aria-pressed={filtered === m}
                className={`team-chip ${filtered === m ? 'on' : ''} ${m.retired ? 'gone' : ''}`}
                title={`筛选 ${m.name} 的消息`} onClick={() => setTeamMemberFilter(filtered === m ? '' : m.id)}>
                <span className={`team-chip-dot ${m.working ? 'working' : ''}`} />{m.name}
              </button>
            ))}
            {filtered && (
              <button className="team-chip-dm" onClick={() => onSelectRoom(filtered.room)}>
                查看 {filtered.name} <Icon name="right" className="ico-xs" />
              </button>
            )}
          </div>
        )}
        {searchOpen && (
          <div className="chat-search-bar">
            <Icon name="search" />
            <input
              ref={searchInputRef} type="search" autoFocus value={searchQuery} aria-label="搜索聊天记录"
              placeholder={inbox ? '搜索消息或成员' : '搜索消息、成员或工具调用'}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                }
              }}
            />
            {searchQuery && <span aria-live="polite">{data.count} 条</span>}
            <button type="button" className="chat-search-close" title="关闭搜索 (Esc)" onClick={closeSearch}>
              <Icon name="x" />
            </button>
          </div>
        )}
        {pending && !answering && (
          <button type="button" className="ask-banner" onClick={() => onSelectRoom('dm')}>
            <Icon name="reply" /><span>{pending} 等你回复</span><Icon name="right" className="ico-xs" />
          </button>
        )}
        <div className="feed-wrap">
          <div className="scroll" id="feed" ref={feedRef} onScroll={handleScroll}>
            <div className="feed-col">
              {data.content}
              {data.feedback}
              {!data.count && !data.content && !data.feedback && (
                <div className="sys-pill-row"><span>{searchQuery ? '没有匹配的聊天记录' : '暂无消息'}</span></div>
              )}
            </div>
          </div>
          {away && (
            <button className="scroll-bottom-pill" onClick={scrollToBottom}>
              <Icon name="down" /> {unread > 0 ? `${unread} 条新消息` : '回到底部'}
            </button>
          )}
        </div>
        <div id="reply">{data.composer}</div>
      </section>
    );
  }

  /* ---------------- LEDGER ROOM ---------------- */
  if (room === 'ledger') {
    return (
      <section id="chat">
        <div className="pane-head">
          <button className="back-btn" onClick={() => onSelectRoom('dm')}>
            <Icon name="back" />
            <span>我的消息</span>
          </button>
          <Avatar kind="ledger" />
          <span className="name">统计</span>
          <span className="meta">实时运行指标</span>
        </div>
        <div className="scroll" id="feed" ref={feedRef}>
          <div className="feed-col">
            <LedgerView
              mode={mode}
              view={view}
              touchedFiles={touchedFiles}
              demoStep={demoStep}
              frame={frame}
              nowMs={nowMs}
            />
          </div>
        </div>
      </section>
    );
  }

  /* ---------------- DEMO MODE ---------------- */
  if (mode === 'demo') {
    const ms = getDemoMessages(demoStep, demoAnswerText);
    const planText = DEMO_PLAN;
    const askText = DEMO_QUESTION;
    const navUpdate = DEMO_UPDATES[demoOpted]!;
    const workers = [0, 1, 2, 3].filter((i) => isDemoWorking(demoStep, i));
    const demoDockTraces = getDemoLiveDockTraces(demoStep);
    const needle = searchQuery.trim().toLowerCase();

    const demoRoomForMemberIdx = (idx: number) => (idx === 0 ? 'root' : String(idx));

    const demoMemberObj =
      safeDemoRoom === 'root'
        ? DEMO_CREW[0]!
        : safeDemoRoom !== 'dm' && safeDemoRoom !== 'team'
          ? DEMO_CREW[Number(safeDemoRoom)]
          : undefined;

    const renderDemoMsg = (
      who: number,
      time: string,
      rawText: string,
      opts: {
        to?: number | null;
        toUser?: boolean;
        variant?: 'default' | 'ask' | 'deliver' | 'notify' | 'peer';
        badge?: string;
        key?: string | number;
        children?: React.ReactNode;
        compact?: boolean;
        animatePop?: boolean;
        clickable?: boolean;
        allowMention?: boolean;
      } = {},
    ) => {
      if (who === -1) {
        const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
        const rcptRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
        return (
          <ChatBubble
            key={opts.key}
            role="user"
            senderName="你"
            senderColor="var(--y)"
            recipientName={rcpt?.name}
            recipientColor={rcpt?.color}
            onClickRecipient={
              rcpt && rcptRoom && opts.clickable && rcptRoom !== safeDemoRoom
                ? () => onSelectRoom(rcptRoom)
                : undefined
            }
            time={time}
            text={rawText}
            animatePop={opts.animatePop}
          >
            {opts.children}
          </ChatBubble>
        );
      }
      const m = DEMO_CREW[who]!;
      const rcpt = opts.to !== undefined && opts.to !== null ? DEMO_CREW[opts.to] : undefined;
      const recipientName = opts.toUser ? '你' : rcpt?.name;
      const recipientColor = opts.toUser ? 'var(--y)' : rcpt?.color;
      const senderTargetRoom = demoRoomForMemberIdx(who);
      const rcptTargetRoom = rcpt ? demoRoomForMemberIdx(rcpt.id) : undefined;
      return (
        <ChatBubble
          key={opts.key}
          role="agent"
          senderName={m.name}
          senderColor={m.color}
          avatarFace={m.face}
          avatarCls={m.cls}
          recipientName={recipientName}
          recipientColor={recipientColor}
          onClickSender={
            opts.clickable && senderTargetRoom !== safeDemoRoom
              ? () => onSelectRoom(senderTargetRoom)
              : undefined
          }
          onClickRecipient={
            opts.clickable && rcptTargetRoom && rcptTargetRoom !== safeDemoRoom
              ? () => onSelectRoom(rcptTargetRoom)
              : undefined
          }
          onMentionSender={
            opts.allowMention && !(demoStep === 3 && (safeDemoRoom === 'dm' || safeDemoRoom === 'team'))
              ? () => composerRef.current?.mention(String(who))
              : undefined
          }
          time={time}
          variant={opts.variant}
          badge={opts.badge}
          text={rawText}
          compact={opts.compact}
          animatePop={opts.animatePop}
        >
          {opts.children}
        </ChatBubble>
      );
    };

    const renderDemoTrace = (trace: DemoTraceItem, key: string, showAgent = false, indented = true) => {
      const m = DEMO_CREW[trace.from]!;
      const targetRoom = demoRoomForMemberIdx(trace.from);
      return (
        <CollapsibleTrace
          key={key}
          kind={trace.kind}
          status={trace.status}
          agentName={showAgent ? m.name : undefined}
          agentColor={showAgent ? m.color : undefined}
          toolName={trace.toolName}
          summary={trace.summary}
          detailText={trace.detailText}
          resultText={trace.resultText}
          exitCode={trace.exitCode}
          durationMs={trace.durationMs}
          diffFilePath={trace.fileIdx !== undefined ? trace.summary : undefined}
          onOpenDiff={trace.fileIdx !== undefined ? () => onOpenDemoFile(trace.fileIdx!) : undefined}
          onJumpAgent={
            showAgent && targetRoom !== safeDemoRoom ? () => onSelectRoom(targetRoom) : undefined
          }
          open={Boolean(expandedTraces[key])}
          onToggleOpen={() => toggleTrace(key)}
          indented={indented}
        />
      );
    };

    type DemoFeedNode = { t: string; key: string; searchText: string; actors?: number[]; node: React.ReactNode };

    const demoNodes: DemoFeedNode[] = (() => {
      const list: DemoFeedNode[] = [];

      if (safeDemoRoom === 'dm') {
        // Pure "Messages directly with User" inbox (zero peer chatter, zero traces)
        list.push({
          t: '00:00',
          key: 'dm-goal',
          searchText: `你 领队 ${DEMO_GOAL}`,
          node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'dm-goal', clickable: true }),
        });

        if (demoStep >= 1) {
          list.push({
            t: '00:14',
            key: 'dm-spawn',
            searchText: '领队 组建了团队 theme nav check',
            node: (
              <div className="sys-pill-row" key="dm-spawn">
                <span>
                  领队 组建了团队：theme、nav、check · 00:14
                  <button
                    type="button"
                    className="sys-pill-link"
                    onClick={() => onSelectRoom('team')}
                  >
                    进入群聊 →
                  </button>
                </span>
              </div>
            ),
          });
          list.push({
            t: '00:14',
            key: 'dm-plan',
            searchText: `领队 ${planText}`,
            node: renderDemoMsg(0, '00:14', planText, {
              key: 'dm-plan',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        if (demoStep >= 3) {
          list.push({
            t: '01:28',
            key: 'dm-ask',
            searchText: `领队 请示 ${askText}`,
            node: renderDemoMsg(0, '01:28', askText, {
              variant: demoStep === 3 ? 'ask' : 'default',
              badge: '请示',
              key: 'dm-ask',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {askText}
                  {demoStep === 3 && (
                    <button className="inline-link" onClick={onOpenPreview}>
                      查看 320px 预览 →
                    </button>
                  )}
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 4) {
          list.push({
            t: '01:29',
            key: 'dm-ans',
            searchText: `你 领队 ${demoAnswerText}`,
            node: renderDemoMsg(-1, '01:29', demoAnswerText, { to: 0, key: 'dm-ans', clickable: true }),
          });
          list.push({
            t: '01:43',
            key: 'dm-nav-fix',
            searchText: `nav ${navUpdate}`,
            node: renderDemoMsg(2, '01:43', navUpdate, {
              variant: 'notify',
              badge: '进展',
              key: 'dm-nav-fix',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 5) {
          list.push({
            t: '02:01',
            key: 'dm-pass',
            searchText: '12 项测试通过',
            node: (
              <div className="sys-pill-row" key="dm-pass">
                <span>✓ 12 项测试通过 · 02:01</span>
              </div>
            ),
          });
          list.push({
            t: '02:04',
            key: 'dm-del',
            searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
            node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
              variant: 'deliver',
              badge: '交付',
              key: 'dm-del',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        demoFollowUps.forEach((fu, idx) => {
          const toIdx =
            fu.toIdx ??
            (fu.room === 'root' || fu.room === 'dm'
              ? 0
              : ['1', '2', '3'].includes(fu.room)
                ? Number(fu.room)
                : 0);
          list.push({
            t: fu.t,
            key: `dm-fu-${idx}`,
            searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
            node: renderDemoMsg(-1, fu.t, fu.text, {
              to: toIdx,
              key: `dm-fu-${idx}`,
              clickable: true,
              animatePop: true,
            }),
          });
        });

        list.sort((a, b) => a.t.localeCompare(b.t));
      } else if (safeDemoRoom === 'team') {
        // Complete team feed: EVERYTHING chronologically!
        list.push({
          t: '00:00',
          key: 'tm-goal',
          searchText: `你 领队 ${DEMO_GOAL}`,
          actors: [0],
          node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { to: 0, key: 'tm-goal', clickable: true }),
        });

        if (showTraces) {
          DEMO_MAIN_TRACES.filter((t) => t.step <= demoStep).forEach((t, i) => {
            list.push({
              t: t.time,
              key: `tm_tr_${t.step}_${i}`,
              searchText: `${DEMO_CREW[t.from]!.name} ${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
              actors: [t.from],
              node: renderDemoTrace(t, `tm_tr_${t.step}_${i}`, true),
            });
          });
          [1, 2, 3].forEach((mIdx) => {
            (DEMO_MEMBER_LOGS[mIdx] ?? [])
              .filter((x) => x[0] <= demoStep && !(mIdx === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
              .forEach(([_, t, s, fIdx], idx) => {
                const traceKey = `tm_log_${mIdx}_${idx}`;
                const toolName = s.startsWith('运行')
                  ? 'shell'
                  : s.startsWith('✎')
                    ? 'edit'
                    : s.startsWith('读取')
                      ? 'read'
                      : undefined;
                const m = DEMO_CREW[mIdx]!;
                list.push({
                  t,
                  key: traceKey,
                  searchText: `${m.name} ${s}`,
                  actors: [mIdx],
                  node: (
                    <CollapsibleTrace
                      key={traceKey}
                      kind="tool"
                      status="done"
                      agentName={m.name}
                      agentColor={m.color}
                      toolName={toolName}
                      summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                      detailText={s}
                      resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                      diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                      onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                      onJumpAgent={() => onSelectRoom(String(mIdx))}
                      open={Boolean(expandedTraces[traceKey])}
                      onToggleOpen={() => toggleTrace(traceKey)}
                    />
                  ),
                });
              });
          });
        }

        if (demoStep >= 1) {
          list.push({
            t: '00:14',
            key: 'tm-join',
            searchText: '领队 邀请 theme nav check 加入群聊',
            actors: [0, 1, 2, 3],
            node: (
              <div className="sys-pill-row" key="tm-join">
                <span>领队 邀请 theme、nav、check 加入群聊 · 00:14</span>
              </div>
            ),
          });
        }

        ms.forEach(([_, a, b, t, s], idx) => {
          list.push({
            t,
            key: `tm-msg-${idx}`,
            searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
            actors: [a, b],
            node: renderDemoMsg(a, t, s, {
              to: b,
              key: `tm-msg-${idx}`,
              clickable: true,
              allowMention: true,
            }),
          });
        });

        if (demoStep >= 3) {
          list.push({
            t: '01:28',
            key: 'tm-ask',
            searchText: `领队 请示 ${askText}`,
            actors: [0],
            node: renderDemoMsg(0, '01:28', askText, {
              toUser: true,
              variant: demoStep === 3 ? 'ask' : 'default',
              badge: '请示',
              key: 'tm-ask',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        if (demoStep >= 4) {
          list.push({
            t: '01:29',
            key: 'tm-ans',
            searchText: `你 领队 ${demoAnswerText}`,
            actors: [0],
            node: renderDemoMsg(-1, '01:29', demoAnswerText, {
              to: 0,
              key: 'tm-ans',
              clickable: true,
            }),
          });
          list.push({
            t: '01:43',
            key: 'tm-nav-fix',
            searchText: `nav ${navUpdate}`,
            actors: [2],
            node: renderDemoMsg(2, '01:43', navUpdate, {
              toUser: true,
              variant: 'notify',
              badge: '进展',
              key: 'tm-nav-fix',
              clickable: true,
              allowMention: true,
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        if (demoStep >= 5) {
          list.push({
            t: '02:01',
            key: 'tm-pass',
            searchText: '验收通过 12 项测试',
            actors: [3],
            node: (
              <div className="sys-pill-row" key="tm-pass">
                <span>✓ 验收通过 · 12 项测试全绿 · 02:01</span>
              </div>
            ),
          });
          list.push({
            t: '02:04',
            key: 'tm-del',
            searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
            actors: [0],
            node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
              toUser: true,
              variant: 'deliver',
              badge: '交付',
              key: 'tm-del',
              clickable: true,
              allowMention: true,
            }),
          });
        }

        demoFollowUps.forEach((fu, idx) => {
          const toIdx =
            fu.toIdx ??
            (fu.room === 'root' || fu.room === 'dm'
              ? 0
              : ['1', '2', '3'].includes(fu.room)
                ? Number(fu.room)
                : 0);
          list.push({
            t: fu.t,
            key: `tm-fu-${idx}`,
            searchText: `你 ${DEMO_CREW[toIdx]?.name ?? ''} ${fu.text}`,
            actors: [toIdx],
            node: renderDemoMsg(-1, fu.t, fu.text, {
              to: toIdx,
              key: `tm-fu-${idx}`,
              clickable: true,
              animatePop: true,
            }),
          });
        });

        list.sort((a, b) => a.t.localeCompare(b.t));
      } else {
        // Unified Member Room (BOTH 领队 `root` AND crew `1`/`2`/`3`!):
        // User <-> Member + Member <-> Peers (`协作`) + Member's own traces
        const id = safeDemoRoom === 'root' ? 0 : Number(safeDemoRoom);

        if (id === 0) {
          list.push({
            t: '00:00',
            key: 'r-goal',
            searchText: `你 ${DEMO_GOAL}`,
            node: renderDemoMsg(-1, '00:00', DEMO_GOAL, { key: 'r-goal' }),
          });
          if (demoStep >= 1) {
            list.push({
              t: '00:14',
              key: 'r-plan',
              searchText: `领队 ${planText}`,
              node: renderDemoMsg(0, '00:14', planText, { key: 'r-plan' }),
            });
          }
          if (demoStep >= 3) {
            list.push({
              t: '01:28',
              key: 'r-ask',
              searchText: `领队 请示 ${askText}`,
              node: renderDemoMsg(0, '01:28', askText, {
                variant: demoStep === 3 ? 'ask' : 'default',
                badge: '请示',
                key: 'r-ask',
                children: (
                  <div className="chat-plain">
                    {askText}
                    {demoStep === 3 && (
                      <button className="inline-link" onClick={onOpenPreview}>
                        查看 320px 预览 →
                      </button>
                    )}
                  </div>
                ),
              }),
            });
          }
          if (demoStep >= 4) {
            list.push({
              t: '01:29',
              key: 'r-ans',
              searchText: `你 ${demoAnswerText}`,
              node: renderDemoMsg(-1, '01:29', demoAnswerText, { key: 'r-ans' }),
            });
          }
          if (demoStep >= 5) {
            list.push({
              t: '02:04',
              key: 'r-del',
              searchText: `领队 交付 ${DEMO_LONG_DELIVERY}`,
              node: renderDemoMsg(0, '02:04', DEMO_LONG_DELIVERY, {
                variant: 'deliver',
                badge: '交付',
                key: 'r-del',
              }),
            });
          }
        }

        if (showTraces) {
          DEMO_MAIN_TRACES.filter((t) => t.from === id && t.step <= demoStep).forEach((t, i) => {
            list.push({
              t: t.time,
              key: `dm_tr_${id}_${i}`,
              searchText: `${t.summary} ${t.detailText} ${t.resultText ?? ''}`,
              node: renderDemoTrace(t, `dm_tr_${id}_${i}`),
            });
          });
          if (id !== 0) {
            (DEMO_MEMBER_LOGS[id] ?? [])
              .filter((x) => x[0] <= demoStep && !(id === 3 && demoStep >= 5 && x[2] === '运行 npm test'))
              .forEach(([_, t, s, fIdx], idx) => {
                const traceKey = `dlog_${id}_${idx}`;
                const toolName = s.startsWith('运行')
                  ? 'shell'
                  : s.startsWith('✎')
                    ? 'edit'
                    : s.startsWith('读取')
                      ? 'read'
                      : undefined;
                list.push({
                  t,
                  key: traceKey,
                  searchText: s,
                  node: (
                    <CollapsibleTrace
                      key={traceKey}
                      kind="tool"
                      status="done"
                      toolName={toolName}
                      summary={s.replace(/^(?:✎\s+[AM]\s+|运行\s+|读取\s+)/, '')}
                      detailText={s}
                      resultText={fIdx !== undefined ? '文件已更新，点击 Diff 可查看具体变更。' : '执行完成。'}
                      diffFilePath={fIdx !== undefined ? s.replace(/^✎\s+[AM]\s+/, '') : undefined}
                      onOpenDiff={fIdx !== undefined ? () => onOpenDemoFile(fIdx) : undefined}
                      open={Boolean(expandedTraces[traceKey])}
                      onToggleOpen={() => toggleTrace(traceKey)}
                    />
                  ),
                });
              });
          }
        }

        // Peer messages involving this member (including 领队!)
        ms.filter((a) => a[1] === id || a[2] === id).forEach(([_, a, b, t, s], idx) => {
          list.push({
            t,
            key: `m-${id}-${idx}`,
            searchText: `${DEMO_CREW[a]!.name} ${DEMO_CREW[b]!.name} ${s}`,
            node: renderDemoMsg(a, t, s, {
              to: b,
              key: `m-${id}-${idx}`,
              variant: 'peer',
              badge: '协作',
              clickable: true,
            }),
          });
        });

        // Nav's direct progress update to User at step 4
        if (id === 2 && demoStep >= 4) {
          list.push({
            t: '01:43',
            key: 'dm-nav-fix',
            searchText: `nav ${navUpdate}`,
            node: renderDemoMsg(2, '01:43', navUpdate, {
              variant: 'notify',
              badge: '进展',
              key: 'dm-nav-fix',
              children: (
                <div className="chat-plain">
                  {navUpdate}
                  <button className="inline-link" onClick={() => onOpenDemoFile(1)}>
                    查看 Nav.tsx 改动 →
                  </button>
                </div>
              ),
            }),
          });
        }

        // User follow-ups addressed to this member
        demoFollowUps
          .filter((fu) => fu.toIdx === id || fu.room === safeDemoRoom)
          .forEach((fu, idx) => {
            list.push({
              t: fu.t,
              key: `fu-m-${id}-${idx}`,
              searchText: `你 ${fu.text}`,
              node: renderDemoMsg(-1, fu.t, fu.text, { key: `fu-m-${id}-${idx}`, animatePop: true }),
            });
          });

        list.sort((a, b) => a.t.localeCompare(b.t));
      }

      return list.filter((entry) => {
        if (safeDemoRoom === 'team' && teamMemberFilter) {
          const idxFilter = Number(teamMemberFilter);
          if (!entry.actors?.includes(idxFilter)) return false;
        }
        if (needle && !entry.searchText.toLowerCase().includes(needle)) return false;
        return true;
      });
    })();

    const members = DEMO_CREW.slice(0, demoStep >= 1 ? DEMO_CREW.length : 1).map((m) => ({
      id: String(m.id), name: m.name, room: demoRoomForMemberIdx(m.id), working: isDemoWorking(demoStep, m.id),
    }));
    const pending = demoStep === 3 ? DEMO_CREW[0]!.name : undefined;
    const answering = !!pending && (inbox || group || activeRoom === 'root');
    const choices = DEMO_CHOICES.map((label, i) => ({ key: i ? 'B' : 'A', label }));
    const feedback = group && tracesEnabled && !needle
      ? demoDockTraces.filter((t) => !teamMemberFilter || teamMemberFilter === String(t.from))
      : [];
    return renderConversation({
      name: demoMemberObj?.name ?? (inbox ? '我的消息' : '团队群聊'),
      subtitle: demoMemberObj
        ? `${demoMemberObj.model} · ${DEMO_STATES[demoMemberObj.id]?.[demoStep]}`
        : inbox ? (pending ? `${pending} 等你回复` : '你与成员之间的消息')
          : `${members.length} 名成员 · ${workers.length} 人工作中`,
      avatar: demoMemberObj
        ? <Avatar face={demoMemberObj.face} cls={demoMemberObj.cls} />
        : <Avatar kind={inbox ? 'dm' : 'group'} />,
      members,
      profile: demoMemberObj && (
        <>
          <div>{demoMemberObj.role}</div>
          <div className="kv">可写范围：{demoMemberObj.paths}</div>
        </>
      ),
      pending,
      answering,
      count: demoNodes.length,
      content: demoNodes.length ? demoNodes.map((n) => n.node) : null,
      feedback: feedback.length ? feedback.map((t) => renderDemoTrace(t, `dock_${t.from}_${t.time}`, true, false)) : null,
      composer: answering ? (
        <AnswerComposer
          name={pending!} choices={choices} selected={choices[demoOption]!.key} note={demoDraft}
          onSelect={(key) => onSelectDemoOption(key === 'A' ? 0 : 1)} onNote={onChangeDemoDraft}
          onPreview={onOpenPreview} onSend={() => { scrollToBottom(); onSubmitDemoAnswer(); }}
        />
      ) : messageComposer(String(demoMemberObj?.id ?? 0)),
    });
  }

  /* ---------------- LIVE MODE ---------------- */
  const rootMember = rId ? view.members[rId] : undefined;
  const rootVis = resolveMemberVisual(view, rootMember, true, frame);
  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const allMembers = view.order
    .map((id) => view.members[id])
    .filter((m): m is Member => Boolean(m));

  const memberRoomOf = (id: string | undefined): string | undefined => {
    const rid = memberToRoomId(id, rId);
    if (!rid) return undefined;
    if (rid === 'root') return 'root';
    return id && view.members[id] ? rid : undefined;
  };

  const resolveRecipient = (toId: string | undefined): { name?: string; color?: string; roomId?: string } => {
    if (!toId) return {};
    if (toId === 'user' || toId === 'you') {
      return { name: '你', color: 'var(--y)' };
    }
    const targetMember = view.members[toId];
    const vis = resolveMemberVisual(view, targetMember, toId === rId, frame);
    return {
      name: actorLabel(view, toId),
      color: vis.color,
      roomId: memberRoomOf(toId),
    };
  };

  const renderLiveTrace = (
    item: ConvItem,
    keyStr: string,
    opts: { showAgent?: boolean; indented?: boolean } = {},
  ) => {
    const senderId = item.from;
    const sender = senderId ? view.members[senderId] : undefined;
    const isSenderRoot = Boolean(senderId && senderId === rId);
    const senderVis = resolveMemberVisual(view, sender, isSenderRoot, frame);
    const shouldPop = item.seq > baseline;
    const jumpRoom = memberRoomOf(senderId);

    if (item.kind === 'think') {
      const status = item.status ?? 'done';
      const summary =
        status === 'running'
          ? extractLatestLine(item.text) || '正在思考…'
          : extractFirstLine(item.text) || '思考过程';
      return (
        <CollapsibleTrace
          key={keyStr}
          kind="think"
          status={status}
          agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
          agentColor={opts.showAgent ? senderVis.color : undefined}
          summary={summary}
          detailText={item.text}
          durationMs={item.durationMs}
          startedAt={item.startedAt ?? item.at}
          nowMs={nowMs}
          onJumpAgent={
            opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
              ? () => onSelectRoom(jumpRoom)
              : undefined
          }
          open={Boolean(expandedTraces[keyStr])}
          onToggleOpen={() => toggleTrace(keyStr)}
          animatePop={shouldPop}
          indented={opts.indented ?? true}
        />
      );
    }

    const rawTool = item.toolName ?? item.text.split(/\s+/)[0] ?? '';
    const summary =
      item.toolTarget ??
      (rawTool && item.text.startsWith(rawTool)
        ? item.text.slice(rawTool.length).trim()
        : item.text);
    const diffPath = extractEditedFilePath(item);

    return (
      <CollapsibleTrace
        key={keyStr}
        kind="tool"
        status={item.status ?? 'done'}
        agentName={opts.showAgent ? actorLabel(view, senderId) : undefined}
        agentColor={opts.showAgent ? senderVis.color : undefined}
        toolName={rawTool}
        summary={summary || rawTool}
        detailText={item.toolArgs ?? item.detail}
        resultText={item.toolResult}
        exitCode={item.exitCode}
        durationMs={item.durationMs}
        startedAt={item.startedAt ?? item.at}
        nowMs={nowMs}
        diffFilePath={diffPath}
        onOpenDiff={diffPath ? onOpenLiveFile : undefined}
        onJumpAgent={
          opts.showAgent && jumpRoom && jumpRoom !== safeLiveRoom
            ? () => onSelectRoom(jumpRoom)
            : undefined
        }
        open={Boolean(expandedTraces[keyStr])}
        onToggleOpen={() => toggleTrace(keyStr)}
        animatePop={shouldPop}
        indented={opts.indented ?? true}
      />
    );
  };

  const isMemberRoom = safeLiveRoom === 'root' || safeLiveRoom.startsWith('member:');
  const currentMemberObj: Member | undefined =
    safeLiveRoom === 'root' ? rootMember : activeMember;

  const renderLiveEntry = (entry: FeedEntry, idx: number) => {
    if (entry.kind === 'team_join') {
      const time = clock.format(entry.at);
      const inviter = actorLabel(view, entry.byId ?? rId);
      const names = entry.memberIds.map((id) => actorLabel(view, id)).join('、');
      const label =
        safeLiveRoom === 'team'
          ? `${inviter} 邀请 ${names} 加入群聊 · ${time}`
          : `${inviter} 组建了团队：${names} · ${time}`;
      return (
        <div className="sys-pill-row" key={entry.key}>
          <span>
            {label}
            {safeLiveRoom === 'dm' && (
              <button
                type="button"
                className="sys-pill-link"
                onClick={() => onSelectRoom('team')}
              >
                进入群聊 →
              </button>
            )}
          </span>
        </div>
      );
    }

    const item = entry.item;
    const prevEntry = idx > 0 ? liveFeedEntries[idx - 1] : undefined;
    const grouped = canGroupLiveBubbles(prevEntry, item);
    const keyStr = `it_${item.seq}`;
    const time = clock.format(item.at);
    const bodyText = item.text || renderPhrase(view, item.phrase);
    const shouldPop = item.seq > baseline;

    if (item.kind === 'user') {
      // In `dm` and `team`, show who you addressed (`→ 领队` / `→ 成员`); in specific member room hide redundant recipient
      const showUserRcpt = (safeLiveRoom === 'dm' || safeLiveRoom === 'team') && Boolean(item.to || rId);
      const rcpt = showUserRcpt ? resolveRecipient(item.to ?? rId) : {};
      return (
        <ChatBubble
          key={keyStr}
          role="user"
          senderName="你"
          senderColor="var(--y)"
          recipientName={rcpt.name}
          recipientColor={rcpt.color}
          onClickRecipient={
            rcpt.roomId && rcpt.roomId !== safeLiveRoom
              ? () => onSelectRoom(rcpt.roomId!)
              : undefined
          }
          time={time}
          text={bodyText}
          grouped={grouped}
          animatePop={shouldPop}
        />
      );
    }

    if (item.kind === 'sys') {
      return (
        <div className="sys-pill-row" key={keyStr}>
          <span>
            {bodyText} · {time}
          </span>
        </div>
      );
    }

    if (item.kind === 'think' || item.kind === 'act') {
      const showAgent = safeLiveRoom === 'team';
      return renderLiveTrace(item, keyStr, { showAgent, indented: true });
    }

    const fromId = item.from;
    const sender = fromId ? view.members[fromId] : undefined;
    const isSenderRoot = Boolean(fromId && fromId === rId);
    const vis = resolveMemberVisual(view, sender, isSenderRoot, frame);
    const senderRoom = memberRoomOf(fromId);

    const isPeerInMemberRoom = Boolean(
      isMemberRoom && currentMemberObj && isPeerMessageInMemberRoom(item, currentMemberObj.id),
    );

    // Recipient display rules:
    // - In `team`: ALWAYS show recipient (`→ 你` for ask/deliver/notify/to=user, or `→ 成员` for peer msgs)
    // - In `root` / `member:<id>`: show recipient for peer-to-peer messages (`msg` where `to !== 'user'`), hide `→ 你` for direct messages
    // - In `dm`: hide `→ 你` (every message in `dm` is already directly to/from you)
    let rcpt: { name?: string; color?: string; roomId?: string } = {};
    if (safeLiveRoom === 'team') {
      if (item.to) {
        rcpt = resolveRecipient(item.to);
      } else if (item.kind === 'ask' || item.kind === 'deliver' || item.kind === 'notify') {
        rcpt = { name: '你', color: 'var(--y)' };
      }
    } else if (isPeerInMemberRoom && item.to) {
      rcpt = resolveRecipient(item.to);
    }

    const variant: 'default' | 'ask' | 'deliver' | 'notify' | 'warn' | 'err' | 'peer' =
      item.kind === 'ask'
        ? view.status === 'waiting' && (!view.question?.actorId || view.question.actorId === fromId)
          ? 'ask'
          : 'default'
        : item.kind === 'deliver'
          ? 'deliver'
          : item.kind === 'notify'
            ? 'notify'
            : item.kind === 'err'
              ? 'err'
              : item.kind === 'warn'
                ? 'warn'
                : isPeerInMemberRoom
                  ? 'peer'
                  : 'default';

    const isErr = item.kind === 'err';
    const badge =
      item.kind === 'ask'
        ? '请示'
        : item.kind === 'deliver'
          ? '交付'
          : item.kind === 'notify'
            ? '进展'
            : isErr
              ? (fromId ? actorLabel(view, fromId) : undefined)
              : item.kind === 'warn'
                ? '提醒'
                : isPeerInMemberRoom
                  ? '协作'
                  : undefined;

    const canClickSender = Boolean(!isErr && senderRoom && senderRoom !== safeLiveRoom);
    const canClickRcpt = Boolean(rcpt.roomId && rcpt.roomId !== safeLiveRoom);
    const canMention = Boolean(
      !isErr &&
      (safeLiveRoom === 'dm' || safeLiveRoom === 'team') &&
        view.status !== 'waiting' &&
        fromId &&
        view.members[fromId]?.status !== 'retired',
    );

    return (
      <ChatBubble
        key={keyStr}
        role="agent"
        senderName={isErr ? 'ERROR' : actorLabel(view, fromId)}
        senderColor={isErr ? 'var(--r)' : vis.color}
        avatarFace={vis.face}
        avatarCls={vis.cls}
        avatarDim={vis.dimmed}
        recipientName={rcpt.name}
        recipientColor={rcpt.color}
        onClickSender={canClickSender ? () => onSelectRoom(senderRoom!) : undefined}
        onClickRecipient={canClickRcpt ? () => onSelectRoom(rcpt.roomId!) : undefined}
        onMentionSender={canMention ? () => composerRef.current?.mention(fromId!) : undefined}
        time={time}
        variant={variant}
        badge={badge}
        text={bodyText}
        grouped={grouped}
        animatePop={shouldPop}
      />
    );
  };

  const members: RoomMember[] = allMembers.map((m) => ({
    id: m.id,
    name: actorLabel(view, m.id),
    room: memberRoomOf(m.id)!,
    working: m.status === 'running' || m.status === 'retry',
    retired: m.status === 'retired',
  }));
  const workers = members.filter((m) => m.working);
  const pending = view.status === 'waiting' ? view.question : undefined;
  const asker = pending && actorLabel(view, pending.actorId ?? rId);
  const answering = !!pending && (inbox || group || safeLiveRoom === getAskerMemberRoomId(view));
  const member = currentMemberObj;
  const visual = member ? resolveMemberVisual(view, member, member.id === rId, frame) : rootVis;
  const profile = member && (
    <>
      {member.instructions && <div>{member.instructions}</div>}
      <div className="kv">
        可写范围：{member.writablePaths.join(' · ') || '整个工作区'}
        {member.waitState?.waitingFor.length
          ? ` · 等待：${member.waitState.waitingFor.map((w) => actorLabel(view, w)).join('、')}`
          : ''}
      </div>
      {member.touchedFiles.length > 0 && (
        <div className="profile-files">
          {member.touchedFiles.map((file) => (
            <button key={file} onClick={() => onOpenLiveFile(file)} title={`查看 ${file} 差异`}>
              <Icon name="file" /> {file}
            </button>
          ))}
        </div>
      )}
    </>
  );

  // Running think/act items already appear in the team feed. Only supplement missing feedback.
  const feedback = group && tracesEnabled && !searchQuery.trim()
    ? workers.filter((worker) => (!teamMemberFilter || teamMemberFilter === worker.id) &&
        !liveFeedEntries.some((e) => e.kind === 'item' && e.item.from === worker.id &&
          (e.item.kind === 'think' || e.item.kind === 'act') && e.item.status === 'running'))
    : [];
  const showStandby = !searchQuery && (inbox || safeLiveRoom === 'root') && view.items.length === 0;
  const standby = showStandby && (
    <div className="standby-card">
      <div className="standby-head">
        <Avatar face={rootVis.face} cls="aroot" />
        <div>
          <h2>开启新对话</h2>
          <p>
            {tauriAvailable
              ? `当前工作区：${workspacePath || '(加载中...)'}`
              : '浏览器支持交互演示。运行真实任务请打开桌面端。'}
          </p>
        </div>
      </div>

      {bridgeError && (
        <div className="form-err" style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ flex: 1 }}>桥接连接异常：{bridgeError}</span>
          {onReconnectBridge && (
            <button type="button" className="play-btn" onClick={onReconnectBridge}>
              重新连接
            </button>
          )}
        </div>
      )}

      <div className="standby-grid">
        <button className="standby-tile" onClick={() => onOpenModal('models')}>
          <strong>模型配置</strong>
          <span>
            {activeProfile
              ? `${activeProfile.name} (${activeProfile.defaultModel})${activeProfile.ready ? '' : ' · 缺 Key'}`
              : '选择用于协作的模型'}
          </span>
        </button>
        <button className="standby-tile" onClick={() => onOpenModal('runs')}>
          <strong>历史运行 · {recentRuns.length}</strong>
          <span>{recentRuns[0] ? `最近：${recentRuns[0].goal || recentRuns[0].runId}` : '暂无历史记录'}</span>
        </button>
        <button className="standby-tile" onClick={() => onSwitchMode('demo')}>
          <strong>体验演示</strong>
          <span>查看团队协作示例</span>
        </button>
      </div>

      {recentRuns.length > 0 && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="d mono" style={{ fontSize: 11.5 }}>最近会话</div>
          {recentRuns.slice(0, 3).map((r) => (
            <button
              key={r.runId}
              className="modal-row"
              onClick={() => void onResumeRun(r.directory || r.runId)}
            >
              <div className="grow">
                <div style={{ fontSize: 13 }}>{r.goal || r.runId}</div>
                <div className="sub">
                  {r.runId} · {r.status}
                  {r.minions ? ` · ${r.minions} 人` : ''}
                </div>
              </div>
              <span className="acc mono" style={{ fontSize: 12 }}>继续</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );

  function liveComposer() {
    if (answering && pending) {
      // A question is shared across the inbox, team, and the asking member's room.
      const key = JSON.stringify([workspacePath, view.runId, pending.actorId, pending.at, pending.text]);
      const choices = extractQuestionChoices(pending.text);
      return (
        <LiveAnswer
          key={key} initial={drafts.get(key)} name={asker!} choices={choices}
          save={(draft) => drafts.set(key, draft)}
          send={async (text) => {
            scrollToBottom();
            const sent = await onReplyLiveQuestion(text);
            if (sent) drafts.delete(key);
            return sent;
          }}
        />
      );
    }
    if (pending) return null;
    if (activeRoom.startsWith('member:') &&
        (view.status !== 'running' || activeMember?.status === 'retired' || !tauriAvailable)) {
      return (
        <div className="inbar-ro">
          <span>{activeMember?.status === 'retired' ? `${activeMember.name} 已离开团队` : '当前仅可浏览历史记录'}</span>
          <button onClick={() => onSelectRoom('dm')}>返回我的消息</button>
        </div>
      );
    }
    const placeholder = !tauriAvailable ? '输入 / 使用命令，或切换至演示'
      : view.status === 'idle' ? '输入任务目标，或输入 / 使用命令'
        : member ? `发消息给 ${actorLabel(view, member.id)}` : undefined;
    return messageComposer(member?.id ?? rId ?? '__root__', placeholder);
  }

  return renderConversation({
    name: inbox ? '我的消息' : group ? '团队群聊' : actorLabel(view, member?.id ?? rId),
    subtitle: inbox ? (asker ? `${asker} 等你回复` : '你与成员之间的消息')
      : group ? `${members.length} 名成员 · ${workers.length} 人工作中`
        : member ? [member.model, memberStatusText(view, member)].filter(Boolean).join(' · ') : '等待任务',
    avatar: isMemberRoom ? <Avatar face={visual.face} cls={visual.cls} dim={visual.dimmed} />
      : <Avatar kind={inbox ? 'dm' : 'group'} />,
    members,
    profile,
    pending: asker,
    answering,
    count: liveFeedEntries.length,
    content: showStandby ? standby : liveFeedEntries.length ? liveFeedEntries.map(renderLiveEntry) : null,
    feedback: feedback.length ? feedback.map((worker) => {
      const m = view.members[worker.id]!;
      const key = `live_${worker.id}`;
      return (
        <CollapsibleTrace
          key={key} kind="think" status="running" agentName={worker.name}
          agentColor={resolveMemberVisual(view, m, worker.id === rId, frame).color}
          summary={memberStatusText(view, m)} detailText={m.liveThink || memberStatusText(view, m)}
          startedAt={m.lastAt} nowMs={nowMs} onJumpAgent={() => onSelectRoom(worker.room)}
          open={Boolean(expandedTraces[key])} onToggleOpen={() => toggleTrace(key)} indented={false}
        />
      );
    }) : null,
    composer: liveComposer(),
  });
}

function LiveAnswer({ name, choices, initial, save, send }: {
  name: string;
  choices: ReturnType<typeof extractQuestionChoices>;
  initial?: Draft;
  save: (draft: Draft) => void;
  send: (text: string) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(initial ?? { text: '' });
  function update(next: Draft) {
    save(next);
    setDraft(next);
  }
  const choice = choices.find((c) => c.key === draft.targetId);
  return (
    <AnswerComposer
      name={name} choices={choices} selected={choice?.key ?? ''} note={draft.text}
      onSelect={(key) => update({ ...draft, targetId: choice?.key === key ? undefined : key })}
      onNote={(text) => update({ ...draft, text })}
      onSend={async () => {
        const selected = choice ? `${choice.key}: ${choice.label}` : '';
        const sent = await send([selected, draft.text.trim()].filter(Boolean).join('。'));
        if (sent) setDraft({ text: '' });
      }}
    />
  );
}
