import { useEffect, useMemo, useRef, useState } from 'react';
import { type ConvItem, type MemberStatus, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual } from '@desktop-lib/avatars';
import { buildRoomFeed, type FeedEntry, memberToRoomId, resolveDefaultDmTarget, resolveRoomMemberId } from '@desktop-lib/chatModel';
import { actorLabel, extractQuestionChoices, memberStatusText, renderPhrase } from '@desktop-lib/format';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { MarkdownText } from './MarkdownText';
import { SessionTelemetryBar } from './SessionTelemetryBar';
import type { ChatRoomId } from './MemberListScreen';

export interface ChatScreenProps {
  view: RunView;
  room: ChatRoomId;
  canSend: boolean;
  connectionStatus?: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized';
  defaultShowTraces?: boolean;
  enterToSend?: boolean;
  autoFollowDmTarget?: boolean;
  resetDirectedTargetAfterSend?: boolean;
  onBack: () => void;
  onSwitchRoom: (nextRoom: ChatRoomId) => void;
  onOpenArtifacts?: () => void;
  onRetryConnect?: () => void;
  onSend: (text: string, targetId?: string) => Promise<void>;
  onAnswer: (text: string) => Promise<void>;
  onStop: () => Promise<void>;
  onStopMinion?: (targetId: string) => Promise<void>;
  onRetryMinion?: (targetId: string) => Promise<void>;
  onCompactMinion?: (targetId: string, resumeAfter?: boolean) => Promise<void>;
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const BADGE_LABEL: Partial<Record<ConvItem['kind'], string>> = {
  deliver: '交付',
  ask: '提问',
  notify: '通知',
  warn: '警告',
  err: '错误',
};

function TraceRow({ view, item }: { view: RunView; item: ConvItem }) {
  const [open, setOpen] = useState(false);
  const content = item.phrase ? renderPhrase(view, item.phrase) : item.text;
  const status = item.status ?? 'done';
  const label = item.kind === 'think' ? '思考' : item.toolName || '工具';
  const preview = (item.toolTarget || content).replace(/\s+/g, ' ').trim();

  return (
    <div className={`trace-item is-${status} ${open ? 'is-open' : ''}`}>
      <button type="button" className="trace-trigger" onClick={() => setOpen(v => !v)} aria-expanded={open}>
        {status === 'running' ? (
          <span className="trace-spinner" aria-hidden="true" />
        ) : (
          <Icon name={item.kind === 'think' ? 'sparkles' : 'terminal'} className="ico-xs" />
        )}
        <span className="trace-actor">{actorLabel(view, item.from)}</span>
        <span className="trace-kind">{label}</span>
        {preview && <span className="trace-preview">{preview}</span>}
        <Icon name={open ? 'down' : 'right'} className="ico-xs trace-chev" />
      </button>
      {open && (
        <div className="trace-detail">
          {content && <pre>{content}</pre>}
          {item.toolArgs && <pre>{item.toolArgs}</pre>}
          {item.toolResult && <pre>{item.toolResult}</pre>}
        </div>
      )}
    </div>
  );
}

function MessageItem({
  view,
  item,
  grouped,
  onClickMember,
}: {
  view: RunView;
  item: ConvItem;
  grouped: boolean;
  onClickMember: (room: ChatRoomId) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const isUser = item.kind === 'user';
  const rId = rootId(view);
  const rawText = (item.phrase ? renderPhrase(view, item.phrase) : item.text).trim();
  const isLong = rawText.length > 600 || rawText.split('\n').length > 14;
  const senderMember = item.from ? view.members[item.from] : undefined;
  const senderVisual = !isUser ? resolveMemberVisual(view, senderMember, item.from === rId) : null;
  const senderRoom = !isUser ? (memberToRoomId(item.from, rId) as ChatRoomId | undefined) : undefined;
  const recipientRoom = item.to && item.to !== 'user' ? (memberToRoomId(item.to, rId) as ChatRoomId | undefined) : undefined;
  const badge = BADGE_LABEL[item.kind];

  if (item.kind === 'sys') {
    return (
      <div className="sys-pill-row">
        {rawText || '系统更新'}
      </div>
    );
  }

  async function copyText() {
    if (!rawText) return;
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* ignore clipboard error */
    }
  }

  return (
    <article className={`msg-row is-${isUser ? 'user' : 'agent'} kind-${item.kind} ${grouped ? 'is-grouped' : ''}`}>
      {!isUser && (
        <div className="msg-av-col">
          {!grouped && (
            senderRoom ? (
              <button type="button" className="msg-av-btn" onClick={() => onClickMember(senderRoom)} aria-label={`进入 ${actorLabel(view, item.from)} 聊天`}>
                <Avatar
                  kind={item.kind === 'err' ? 'err' : 'member'}
                  face={senderVisual?.face}
                  cls={senderVisual?.cls}
                  dim={senderVisual?.dimmed}
                  size="sm"
                />
              </button>
            ) : (
              <Avatar
                kind={item.kind === 'err' ? 'err' : 'member'}
                face={senderVisual?.face}
                cls={senderVisual?.cls}
                dim={senderVisual?.dimmed}
                size="sm"
              />
            )
          )}
        </div>
      )}

      <div className="msg-col">
        {!grouped && (
          <div className="msg-meta">
            {!isUser && (
              <span className="msg-name" style={{ color: senderVisual?.color }}>
                {actorLabel(view, item.from)}
              </span>
            )}
            {item.to && item.to !== 'user' && (
              <span className="msg-to">
                <span className="msg-arrow">→</span>
                {recipientRoom ? (
                  <button type="button" className="msg-to-btn" onClick={() => onClickMember(recipientRoom)}>
                    {actorLabel(view, item.to)}
                  </button>
                ) : (
                  <span>{actorLabel(view, item.to)}</span>
                )}
              </span>
            )}
            {badge && <span className={`msg-badge kind-${item.kind}`}>{badge}</span>}
            <time className="msg-time">{clock.format(item.at)}</time>
          </div>
        )}

        <div className={`msg-bubble ${isLong && !expanded ? 'is-clamped' : ''}`}>
          <div className="msg-bubble-content">
            {isUser ? <div className="msg-plain">{rawText}</div> : <MarkdownText text={rawText} />}
          </div>
          <div className="msg-bubble-foot">
            {isLong && (
              <button type="button" className="bubble-mini-btn" onClick={() => setExpanded(v => !v)}>
                {expanded ? '收起' : '展开全文'}
              </button>
            )}
            {rawText && (
              <button type="button" className="bubble-mini-btn" onClick={() => void copyText()} aria-label="复制消息">
                <Icon name={copied ? 'check' : 'copy'} className="ico-xs" />
              </button>
            )}
          </div>
        </div>
      </div>
    </article>
  );
}

export function ChatScreen({
  view,
  room,
  canSend,
  connectionStatus = 'connected',
  defaultShowTraces = false,
  enterToSend = false,
  autoFollowDmTarget = true,
  resetDirectedTargetAfterSend = true,
  onBack,
  onSwitchRoom,
  onOpenArtifacts,
  onRetryConnect,
  onSend,
  onAnswer,
  onStop,
  onStopMinion,
  onRetryMinion,
  onCompactMinion,
}: ChatScreenProps) {
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [directedTarget, setDirectedTarget] = useState<string>('');
  const [selectedChoice, setSelectedChoice] = useState('');
  const [showTraces, setShowTraces] = useState(defaultShowTraces);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(120);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [confirmStop, setConfirmStop] = useState(false);
  const [error, setError] = useState('');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [atBottom, setAtBottom] = useState(true);

  const feedRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const stickBottom = useRef(true);

  const rId = rootId(view);
  const memberId = resolveRoomMemberId(room, rId);
  const roomMember = memberId ? view.members[memberId] : undefined;
  const isRoot = room === 'root';
  const visual = roomMember || isRoot ? resolveMemberVisual(view, roomMember, isRoot) : null;
  const activeRun = view.status === 'running' || view.status === 'waiting';
  const pendingQuestion = view.status === 'waiting' ? view.question : undefined;
  const choices = useMemo(
    () => (pendingQuestion ? extractQuestionChoices(pendingQuestion.text) : []),
    [pendingQuestion?.text],
  );

  const draftKey = `${view.runId ?? 'blank'}:${room}`;
  const draft = drafts[draftKey] ?? '';

  const entries = useMemo(
    () => buildRoomFeed(view, room, { showTraces, searchQuery: query }),
    [view, view.items, view.items.length, view.seq, room, showTraces, query],
  );

  const preloadAnchorHeight = useRef<number | null>(null);

  useEffect(() => {
    setShowTraces(defaultShowTraces);
  }, [defaultShowTraces]);

  useEffect(() => {
    setLimit(120);
    setQuery('');
    setSearchOpen(false);
    setConfirmStop(false);
    setDirectedTarget('');
    setError('');
    stickBottom.current = true;
    setAtBottom(true);
  }, [room, view.runId]);

  // Intercept Android back when search or stop confirm overlay is open
  useEffect(() => {
    if (!searchOpen && !confirmStop) return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (confirmStop) setConfirmStop(false);
      else if (searchOpen) { setSearchOpen(false); setQuery(''); }
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [searchOpen, confirmStop]);

  // Keep latest message visible when virtual keyboard resizes feed container
  useEffect(() => {
    const el = feedRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickBottom.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setSelectedChoice('');
  }, [pendingQuestion?.text]);

  useEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (preloadAnchorHeight.current !== null) {
      el.scrollTop += el.scrollHeight - preloadAnchorHeight.current;
      preloadAnchorHeight.current = null;
      return;
    }
    if (stickBottom.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [entries.length, view.seq, room, limit]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  function scrollToBottom() {
    if (!feedRef.current) return;
    stickBottom.current = true;
    setAtBottom(true);
    feedRef.current.scrollTo({ top: feedRef.current.scrollHeight, behavior: 'smooth' });
  }

  async function handleSubmit() {
    if (!canSend || sending) return;
    const picked = choices.find(c => c.key === selectedChoice);
    const composed = pendingQuestion
      ? [picked ? `${picked.key}: ${picked.label}` : '', draft.trim()].filter(Boolean).join('。')
      : draft.trim();
    if (!composed) return;

    setSending(true);
    setError('');
    try {
      if (pendingQuestion) {
        await onAnswer(composed);
        setSelectedChoice('');
      } else {
        const defaultDmTargetId = room === 'dm'
          ? resolveDefaultDmTarget(view, autoFollowDmTarget, '')
          : (rId ?? '');
        const effectiveDefaultTarget = defaultDmTargetId && defaultDmTargetId !== rId ? defaultDmTargetId : undefined;
        const target = room.startsWith('member:')
          ? room.slice(7)
          : room === 'root'
            ? rId
            : directedTarget || effectiveDefaultTarget;
        await onSend(composed, target);
        if (resetDirectedTargetAfterSend) {
          setDirectedTarget('');
        }
      }
      setDrafts(prev => ({ ...prev, [draftKey]: '' }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setSending(false);
    }
  }

  async function handleStop() {
    if (stopping || !canSend) return;
    setStopping(true);
    try {
      await onStop();
      setConfirmStop(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setStopping(false);
    }
  }

  const roomTitle =
    room === 'dm' ? '我的消息' : room === 'team' ? '团队群聊' : isRoot ? '领队' : roomMember?.name || memberId || '成员';

  let roomStatus: MemberStatus | undefined;
  if (roomMember || isRoot) {
    roomStatus = roomMember?.status ?? 'idle';
    if (pendingQuestion && pendingQuestion.actorId === (memberId ?? rId)) roomStatus = 'waiting';
    else if (isRoot && view.status === 'completed') roomStatus = 'done';
    else if (isRoot && view.status === 'stopped') roomStatus = 'failed';
  }

  const roomSub =
    room === 'team'
      ? `${Object.keys(view.members).length} 位成员协作`
      : room === 'dm'
        ? view.status === 'running'
          ? '团队正在处理任务…'
          : view.status === 'waiting'
            ? '等待你的回复'
            : view.status === 'completed'
              ? '本轮已交付 · 可继续追问'
              : view.status === 'stopped'
                ? '已停止 · 可继续发消息'
                : '发送消息以启动任务'
        : roomMember
          ? memberStatusText(view, roomMember)
          : '待命 · 发消息启动任务';

  const visible = entries.slice(-limit);
  const renderedRows: React.ReactNode[] = [];
  const isCompletedTrace = (entry: FeedEntry | undefined) =>
    entry?.kind === 'item' && (entry.item.kind === 'act' || entry.item.kind === 'think') && entry.item.status === 'done';

  let prevMsg: ConvItem | null = null;
  for (let i = 0; i < visible.length; i++) {
    const entry = visible[i]!;
    if (!query.trim() && isCompletedTrace(entry)) {
      let end = i;
      while (end + 1 < visible.length && isCompletedTrace(visible[end + 1])) end++;
      if (end > i && entry.kind === 'item') {
        const batch = visible.slice(i, end + 1).flatMap(row => (row.kind === 'item' ? [row.item] : []));
        const groupKey = `${draftKey}:grp:${entry.item.seq}`;
        const isOpen = Boolean(expandedGroups[groupKey]);
        const actorNames = [...new Set(batch.map(it => actorLabel(view, it.from)))].join('、');
        renderedRows.push(
          <div key={groupKey} className={`trace-group ${isOpen ? 'is-open' : ''}`}>
            <button
              type="button"
              className="trace-group-toggle"
              onClick={() => setExpandedGroups(prev => ({ ...prev, [groupKey]: !isOpen }))}
              aria-expanded={isOpen}
            >
              <Icon name="terminal" className="ico-xs" />
              <span>已完成 {batch.length} 项执行记录 · {actorNames}</span>
              <Icon name={isOpen ? 'down' : 'right'} className="ico-xs trace-chev" />
            </button>
            {isOpen && (
              <div className="trace-group-body">
                {batch.map(it => <TraceRow key={it.seq} view={view} item={it} />)}
              </div>
            )}
          </div>,
        );
        prevMsg = null;
        i = end;
        continue;
      }
    }

    if (entry.kind === 'team_join') {
      renderedRows.push(
        <div key={entry.key} className="sys-pill-row">
          {entry.memberIds.map(id => actorLabel(view, id)).join('、')} 加入团队
        </div>,
      );
      prevMsg = null;
      continue;
    }

    const item = entry.item;
    if (item.kind === 'act' || item.kind === 'think') {
      renderedRows.push(<TraceRow key={item.seq} view={view} item={item} />);
      prevMsg = null;
      continue;
    }

    const grouped = Boolean(
      prevMsg &&
      item.kind !== 'sys' &&
      prevMsg.kind === item.kind &&
      prevMsg.from === item.from &&
      prevMsg.to === item.to &&
      item.at - prevMsg.at < 120_000,
    );
    renderedRows.push(
      <MessageItem
        key={item.seq}
        view={view}
        item={item}
        grouped={grouped}
        onClickMember={onSwitchRoom}
      />,
    );
    prevMsg = item.kind === 'sys' ? null : item;
  }

  const allMembers = useMemo(
    () => view.order.map(id => view.members[id]).filter((m): m is NonNullable<typeof m> => Boolean(m && m.status !== 'retired')),
    [view, view.order, view.members, view.seq],
  );
  const workingMembers = useMemo(
    () => allMembers.filter(m => m.status === 'running' || m.status === 'retry'),
    [allMembers, view.seq],
  );
  const touchedFileCount = useMemo(
    () => new Set(allMembers.flatMap(m => m.touchedFiles)).size,
    [allMembers, view.seq],
  );

  const canSubmitNow =
    canSend && !sending && (Boolean(draft.trim()) || (Boolean(pendingQuestion) && Boolean(selectedChoice)));
  const defaultDmTargetId = room === 'dm'
    ? resolveDefaultDmTarget(view, autoFollowDmTarget, rId ?? '')
    : (rId ?? '');
  const defaultDmTargetLabel = defaultDmTargetId ? actorLabel(view, defaultDmTargetId) : '领队';

  const placeholder = pendingQuestion
    ? choices.length
      ? '补充说明，或直接点选上方选项…'
      : '输入你的回答…'
    : !view.runId || view.status === 'idle'
      ? '输入任务目标，立即开始协作…'
      : room === 'dm'
        ? `回复 @${defaultDmTargetLabel}，或点选下方成员…`
        : room === 'team'
          ? view.status === 'running'
            ? '发送消息给团队…'
            : '继续追问或下达新指令…'
          : `发消息给 ${roomTitle}…`;

  return (
    <div className="screen chat-screen">
      <header className="nav-header chat-header">
        <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回成员列表">
          <Icon name="back" />
        </button>

        <div className="chat-head-id">
          {room === 'dm' ? (
            <Avatar kind="dm" size="sm" />
          ) : room === 'team' ? (
            <Avatar kind="group" size="sm" />
          ) : (
            <Avatar
              face={visual?.face}
              cls={visual?.cls}
              dim={visual?.dimmed}
              status={roomStatus}
              pulse={roomStatus === 'running' || roomStatus === 'retry'}
              size="sm"
            />
          )}
          <div className="nav-title-block">
            <strong>{roomTitle}</strong>
            <small>{roomSub}</small>
          </div>
        </div>

        <div className="nav-actions">
          {onOpenArtifacts && touchedFileCount > 0 && (
            <button
              type="button"
              className="nav-icon-btn has-badge"
              onClick={onOpenArtifacts}
              aria-label="查看变更产物"
            >
              <Icon name="folder" className="ico-xs" />
              <span className="icon-count">{touchedFileCount}</span>
            </button>
          )}
          {room !== 'dm' && (
            <button
              type="button"
              className={`nav-icon-btn ${showTraces ? 'is-on' : ''}`}
              onClick={() => setShowTraces(v => !v)}
              aria-label={showTraces ? '隐藏执行过程' : '显示执行过程'}
            >
              <Icon name={showTraces ? 'eye' : 'eyeOff'} className="ico-xs" />
            </button>
          )}
          <button
            type="button"
            className={`nav-icon-btn ${searchOpen ? 'is-on' : ''}`}
            onClick={() => setSearchOpen(v => !v)}
            aria-label="搜索消息"
          >
            <Icon name="search" className="ico-xs" />
          </button>
          {memberId && roomMember && (roomMember.status === 'failed' || (roomMember.status === 'idle' && (view.status === 'stopped' || roomMember.usage.total > 0 || view.items.length > 0))) && onRetryMinion && (
            <button
              type="button"
              className="nav-icon-btn"
              disabled={!canSend || stopping}
              onClick={() => { void onRetryMinion(memberId).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); }}
              aria-label={`原地重试 ${roomTitle}`}
            >
              <Icon name="refresh" className="ico-xs" />
            </button>
          )}
          {memberId && roomMember && (roomMember.status === 'running' || roomMember.status === 'retry' || roomMember.status === 'queued') && onStopMinion ? (
            <button
              type="button"
              className="nav-stop-btn"
              disabled={!canSend || stopping}
              onClick={() => { void onStopMinion(memberId).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); }}
              aria-label={`仅停止 ${roomTitle}`}
            >
              <Icon name="stop" className="ico-xs" />
            </button>
          ) : activeRun && !confirmStop && (
            <button
              type="button"
              className="nav-stop-btn"
              disabled={!canSend || stopping}
              onClick={() => setConfirmStop(true)}
              aria-label="停止运行"
            >
              <Icon name="stop" className="ico-xs" />
            </button>
          )}
        </div>
      </header>

      <SessionTelemetryBar view={view} variant="slim" />

      {connectionStatus !== 'connected' && (
        <div className="offline-strip" role="status">
          <span>{connectionStatus === 'reconnecting' ? '离线 · 重连中…' : '离线 · 正在恢复连接'}</span>
          {onRetryConnect && (
            <button type="button" onClick={onRetryConnect}>重试</button>
          )}
        </div>
      )}

      {confirmStop && activeRun && (
        <div className="confirm-strip" role="alert">
          <span>停止当前会话运行？</span>
          <div className="confirm-strip-actions">
            <button type="button" className="btn-danger-sm" disabled={stopping} onClick={() => void handleStop()}>
              {stopping ? '停止中…' : '确认停止'}
            </button>
            <button type="button" className="btn-ghost-sm" onClick={() => setConfirmStop(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {searchOpen && (
        <div className="chat-search-strip">
          <div className="im-search-box">
            <Icon name="search" className="ico-xs" />
            <input
              autoFocus
              type="search"
              placeholder="搜索当前对话消息"
              value={query}
              onChange={event => setQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="input-clear" onClick={() => setQuery('')} aria-label="清空搜索">
                <Icon name="x" className="ico-xs" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="chat-feed-wrap">
        <div
          ref={feedRef}
          className="chat-feed"
          aria-live="polite"
          onScroll={() => {
            const el = feedRef.current;
            if (!el) return;
            const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            stickBottom.current = nearBottom;
            setAtBottom(nearBottom);
          }}
        >
          {entries.length > limit && (
            <button
              type="button"
              className="load-older-btn"
              onClick={() => {
                if (feedRef.current) preloadAnchorHeight.current = feedRef.current.scrollHeight;
                stickBottom.current = false;
                setLimit(n => n + 120);
              }}
            >
              加载更早消息（还有 {entries.length - limit} 条）
            </button>
          )}

          {entries.length === 0 ? (
            <div className="chat-empty">
              <p>
                {query
                  ? '没有找到匹配的消息'
                  : !view.runId || view.status === 'idle'
                    ? '在下方输入任务目标，电脑端的 AI 团队会立即开始协作。'
                    : '暂无消息记录'}
              </p>
            </div>
          ) : (
            renderedRows
          )}
        </div>

        {!atBottom && entries.length > 0 && (
          <button type="button" className="scroll-down-fab" onClick={scrollToBottom} aria-label="回到底部">
            <Icon name="down" className="ico-xs" />
          </button>
        )}
      </div>

      {!pendingQuestion && workingMembers.length > 0 && !showTraces && (
        <div className="live-pulse-bar" role="status">
          <span className="trace-spinner" aria-hidden="true" />
          <span className="live-pulse-text">
            {workingMembers.slice(0, 2).map(m => `${actorLabel(view, m.id)}：${memberStatusText(view, m)}`).join(' · ')}
          </span>
          {room !== 'dm' && (
            <button type="button" className="live-pulse-toggle" onClick={() => setShowTraces(true)}>
              展开过程
            </button>
          )}
        </div>
      )}

      {pendingQuestion && (
        <div className="answer-box">
          <div className="answer-box-head">
            <span className="ask-strip-badge">等待回复</span>
            <strong>{actorLabel(view, pendingQuestion.actorId ?? rId)} 正在等你确认</strong>
          </div>
          <p className="answer-box-q">{pendingQuestion.text}</p>
          {choices.length > 0 && (
            <div className="choice-grid">
              {choices.map(c => (
                <button
                  key={c.key}
                  type="button"
                  className={`choice-pill ${selectedChoice === c.key ? 'is-selected' : ''}`}
                  onClick={() => setSelectedChoice(prev => (prev === c.key ? '' : c.key))}
                >
                  <b>{c.key}</b>
                  <span>{c.label}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}

      <form
        className="im-composer"
        onSubmit={event => {
          event.preventDefault();
          void handleSubmit();
        }}
      >
        {!pendingQuestion && (room === 'dm' || room === 'team') && allMembers.length > 1 && (
          <div className="mobile-mention-bar" aria-label="选择定向发送成员">
            <button
              type="button"
              className={`mobile-mention-chip ${!directedTarget ? 'is-on' : ''}`}
              onClick={() => setDirectedTarget('')}
            >
              @{defaultDmTargetLabel} (默认)
            </button>
            {allMembers.filter(m => m.id !== defaultDmTargetId).map(m => (
              <button
                key={m.id}
                type="button"
                className={`mobile-mention-chip ${directedTarget === m.id ? 'is-on' : ''}`}
                onClick={() => setDirectedTarget(prev => (prev === m.id ? '' : m.id))}
              >
                @{m.name}
              </button>
            ))}
          </div>
        )}
        <div className={`im-composer-box ${directedTarget ? 'is-directed' : ''}`}>
          <textarea
            ref={textareaRef}
            rows={1}
            readOnly={sending}
            placeholder={
              !canSend
                ? '离线 · 重连中…'
                : directedTarget
                  ? `定向发给 @${actorLabel(view, directedTarget)}${resetDirectedTargetAfterSend ? '（发后归位）' : ''}…`
                  : placeholder
            }
            value={draft}
            onChange={event => setDrafts(prev => ({ ...prev, [draftKey]: event.target.value }))}
            onKeyDown={event => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              if ((enterToSend && !event.shiftKey) || (!enterToSend && (event.ctrlKey || event.metaKey))) {
                event.preventDefault();
                void handleSubmit();
              }
            }}
            aria-label={pendingQuestion ? '输入回答' : '输入消息'}
          />
          <button
            type="submit"
            className="im-send-btn"
            disabled={!canSubmitNow}
            aria-label={pendingQuestion ? '提交回答' : '发送消息'}
          >
            <Icon name="send" className="ico-xs" />
          </button>
        </div>
      </form>
    </div>
  );
}
