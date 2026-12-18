import { useState, type ReactNode, type RefObject } from 'react';
import { type ConvItem, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual } from '@desktop-lib/avatars';
import { type FeedEntry, memberToRoomId } from '@desktop-lib/chatModel';
import { actorLabel, renderPhrase } from '@desktop-lib/format';
import { Avatar } from '../Avatar';
import { Icon } from '../Icons';
import { MarkdownText } from '../MarkdownText';
import type { ChatRoomId } from '../MemberListScreen';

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

export interface ChatFeedProps {
  view: RunView;
  entries: FeedEntry[];
  limit: number;
  query: string;
  draftKey: string;
  expandedGroups: Record<string, boolean>;
  atBottom: boolean;
  feedRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  onLoadOlder: () => void;
  onToggleGroup: (groupKey: string, nextOpen: boolean) => void;
  onSwitchRoom: (room: ChatRoomId) => void;
  onScrollToBottom: () => void;
}

export function ChatFeed({
  view,
  entries,
  limit,
  query,
  draftKey,
  expandedGroups,
  atBottom,
  feedRef,
  onScroll,
  onLoadOlder,
  onToggleGroup,
  onSwitchRoom,
  onScrollToBottom,
}: ChatFeedProps) {
  const visible = entries.slice(-limit);
  const renderedRows: ReactNode[] = [];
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
              onClick={() => onToggleGroup(groupKey, !isOpen)}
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
      prevMsg
      && item.kind !== 'sys'
      && prevMsg.kind === item.kind
      && prevMsg.from === item.from
      && prevMsg.to === item.to
      && item.at - prevMsg.at < 120_000,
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

  return (
    <div className="chat-feed-wrap">
      <div ref={feedRef} className="chat-feed" aria-live="polite" onScroll={onScroll}>
        {entries.length > limit && (
          <button type="button" className="load-older-btn" onClick={onLoadOlder}>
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
        <button type="button" className="scroll-down-fab" onClick={onScrollToBottom} aria-label="回到底部">
          <Icon name="down" className="ico-xs" />
        </button>
      )}
    </div>
  );
}
