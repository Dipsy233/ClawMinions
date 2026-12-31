import React, { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@claw-web/components/Icons';
import type { MessageFilter } from '@claw-web/lib/chatModel';
import type { Conversation } from './types';
import type { useEarlierMessages } from './useEarlierMessages';
import { TeamSidebar } from './TeamSidebar';
import { RecipientActivity } from './ChatBubble';

export interface RoomShellProps {
  data: Conversation;
  inbox: boolean;
  group: boolean;
  actionsHost: HTMLDivElement | null;
  disconnected: boolean;
  searchOpen: boolean;
  searchQuery: string;
  onSearchQuery: (value: string) => void;
  onCloseSearch: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  tracesEnabled: boolean;
  onToggleTraces: () => void;
  systemEnabled: boolean;
  onToggleSystem: () => void;
  activeRoom: string;
  typeFilter: MessageFilter;
  onTypeFilter: (value: MessageFilter) => void;
  teamMemberFilter: string;
  onTeamMemberFilter: (id: string) => void;
  pairFilter?: [string, string] | null;
  pairFilterLabel?: string;
  onClearPairFilter?: () => void;
  onSelectRoom: (room: string) => void;
  feedRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  scrollToBottom: () => void;
  away: boolean;
  unread: number;
  start: number;
  end: number;
  earlier?: ReturnType<typeof useEarlierMessages>;
  onLoadOlder: () => void;
  onLoadNewer: () => void;
  match: number;
  onNavigate: (delta: number) => void;
  onJumpToEntry: (key: string) => void;
  onReturnFromJump: () => void;
  canReturnFromJump: boolean;
}

export function RoomShell(props: RoomShellProps) {
  const {
    data, inbox, group, actionsHost, disconnected,
    searchOpen, searchQuery, onSearchQuery, onCloseSearch, searchInputRef,
    tracesEnabled, onToggleTraces, systemEnabled, onToggleSystem, activeRoom,
    typeFilter, onTypeFilter, teamMemberFilter, onTeamMemberFilter,
    pairFilter, pairFilterLabel, onClearPairFilter,
    onSelectRoom, feedRef, onScroll, scrollToBottom, away, unread,
    start, end, earlier, onLoadOlder, onLoadNewer, match, onNavigate, onJumpToEntry, onReturnFromJump, canReturnFromJump,
  } = props;
  const { members, milestones, name, pending } = data;
  const recipientActivity = React.useMemo(() => new Map(members.map(m => [m.id, m.activity])), [members]);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtered = members.find((m) => m.id === teamMemberFilter);
  const content = useRef<HTMLDivElement>(null);
  const searching = Boolean(searchQuery.trim());
  const hasActiveFilter = Boolean(typeFilter || teamMemberFilter || pairFilter);
  const historyButton = earlier && (
    <button type="button" className="load-history" onClick={earlier.load} disabled={earlier.disabled}
      title="从当前会话读取更早的聊天消息，不含工具和思考过程">
      {earlier.status === 'loading' ? '正在加载…' : earlier.status === 'failed' ? '加载失败，重试'
        : earlier.status === 'skipped' ? '本页无匹配，继续加载' : searching ? '查找更早' : '↑ 加载更早的聊天记录'}
    </button>
  );

  // Use DOM marks only within rendered messages; Markdown stays cached and source text remains intact.
  useLayoutEffect(() => {
    const node = content.current!;
    const needle = searchQuery.trim().toLowerCase();
    if (!needle) return;
    // CSS Custom Highlight paints matches without modifying React-owned text nodes.
    const ranges: Range[] = [];
    let current: Node | null;
    const all = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    while ((current = all.nextNode())) {
      const lower = (current.textContent ?? '').toLowerCase();
      let from = 0;
      let at: number;
      while ((at = lower.indexOf(needle, from)) >= 0) {
        const range = new Range();
        range.setStart(current, at);
        range.setEnd(current, at + needle.length);
        ranges.push(range);
        from = at + needle.length;
      }
    }
    const css = CSS as typeof CSS & { highlights?: Map<string, unknown> };
    const HighlightType = (window as unknown as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
    if (HighlightType) css.highlights?.set('message-search', new HighlightType(...ranges));
    return () => { css.highlights?.delete('message-search'); };
  }, [data, searchQuery, start, end]);

  useLayoutEffect(() => {
    if (!searching) return;
    const entry = content.current?.querySelectorAll<HTMLElement>('[data-entry]')[match - start];
    entry?.scrollIntoView({ block: 'center' });
    content.current?.querySelector('[aria-current]')?.removeAttribute('aria-current');
    entry?.setAttribute('aria-current', 'true');
    return () => entry?.removeAttribute('aria-current');
  }, [searching, match, start, data.keys[match]]);

  const [dismissedAttentionKeys, setDismissedAttentionKeys] = useState<Set<string>>(() => new Set());
  const [attentionInView, setAttentionInView] = useState(false);
  const attentionKey = data.attentionEntryKey;
  const attentionDismissible = data.attentionDismissible ?? !pending;
  const isAttentionDismissed = Boolean(attentionKey && attentionDismissible && dismissedAttentionKeys.has(attentionKey));

  useLayoutEffect(() => {
    if (!attentionKey || !attentionDismissible || isAttentionDismissed) {
      setAttentionInView(false);
      return;
    }
    const feed = feedRef.current;
    const node = content.current?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(attentionKey)}"]`);
    if (!feed || !node) {
      setAttentionInView(false);
      return;
    }
    const checkVisible = () => {
      const feedRect = feed.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const visible = nodeRect.height > 0 && nodeRect.bottom > feedRect.top + 8 && nodeRect.top < feedRect.bottom - 8;
      setAttentionInView(visible);
      if (visible && attentionDismissible) {
        setDismissedAttentionKeys((prev) => {
          if (prev.has(attentionKey)) return prev;
          const next = new Set(prev);
          next.add(attentionKey);
          return next;
        });
      }
    };
    checkVisible();
    feed.addEventListener('scroll', checkVisible, { passive: true });
    return () => feed.removeEventListener('scroll', checkVisible);
  }, [attentionKey, attentionDismissible, isAttentionDismissed, feedRef, start, end, away]);

  const showAttentionPill = Boolean(attentionKey && !isAttentionDismissed && (!attentionDismissible || !attentionInView));

  function jumpToAttention() {
    if (!attentionKey) return;
    if (!data.keys.includes(attentionKey) && pending) onSelectRoom('dm');
    else onJumpToEntry(attentionKey);
  }

  const visibleKeysSet = new Set(data.keys.slice(start, end));
  const showTurnNavigator = Boolean(
    !searching &&
    milestones &&
    milestones.length >= 2 &&
    data.count >= 6,
  );

  return (
    <section id="chat" aria-label={name}>
      {actionsHost && createPortal(<>
        {members.length > 0 && (
          <TeamSidebar members={members} activeRoom={activeRoom} disconnected={disconnected} onSelectRoom={onSelectRoom} />
        )}
        {group && members.length > 0 && (
          <button type="button" className={`pane-tool-btn ${filtersOpen || filtered || pairFilter ? 'on' : ''}`}
            aria-label="按成员筛选消息" title="按成员筛选消息" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(v => !v)}>
            <Icon name="sliders" />
          </button>
        )}
        {!inbox && <button type="button" className={`pane-tool-btn ${tracesEnabled ? 'on' : ''}`} aria-label="过程" title="显示或隐藏思考、工具调用与个人房私有草稿" aria-pressed={tracesEnabled} onClick={onToggleTraces}><Icon name="terminal" /></button>}
        <button type="button" className={`pane-tool-btn ${!systemEnabled ? 'on' : ''}`} aria-label={systemEnabled ? '警告' : '已屏蔽'} title={systemEnabled ? '屏蔽错误与警告' : '显示错误与警告'} aria-pressed={!systemEnabled} onClick={onToggleSystem}><Icon name={systemEnabled ? 'alert' : 'alertOff'} /></button>
      </>, actionsHost)}

      {group && filtersOpen && members.length > 0 && (
        <div className="team-members-strip" aria-label="按成员筛选消息">
          <button
            className={`team-chip ${!filtered && !pairFilter ? 'on' : ''}`}
            aria-pressed={!filtered && !pairFilter}
            onClick={() => {
              setFiltersOpen(false);
              onTeamMemberFilter('');
              onClearPairFilter?.();
            }}
          >
            全部
          </button>
          {members.map((m) => (
            <button
              key={m.id}
              aria-pressed={filtered === m}
              className={`team-chip ${filtered === m ? 'on' : ''} ${m.retired ? 'gone' : ''}`}
              title={`筛选 ${m.name} 的消息${disconnected ? '' : ` · ${m.activity}`}`}
              onClick={() => { setFiltersOpen(false); onTeamMemberFilter(filtered === m ? '' : m.id); }}
            >
              <span className={`team-chip-dot ${!disconnected && m.working ? 'working' : ''}`} />{m.name}
            </button>
          ))}
          {filtered && (
            <button className="team-chip-dm" onClick={() => onSelectRoom(filtered.room)}>
              查看 {filtered.name}<Icon name="right" className="ico-xs" />
            </button>
          )}
        </div>
      )}

      {searchOpen && (
        <div className="chat-search-bar">
          <Icon name="search" />
          <input
            ref={searchInputRef}
            type="search"
            autoFocus
            value={searchQuery}
            aria-label="搜索聊天记录"
            placeholder={inbox ? '搜索消息或成员' : '搜索消息、成员或工具调用'}
            onChange={(e) => onSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCloseSearch(); }
              if (e.key === 'Enter') { e.preventDefault(); onNavigate(e.shiftKey ? -1 : 1); }
            }}
          />
          <select aria-label="按消息类型筛选" value={typeFilter} onChange={(e) => onTypeFilter(e.target.value as MessageFilter)}>
            <option value="">全部类型</option>
            <option value="message">消息</option>
            <option value="attachment">含附件</option>
            <option value="inbox">用户收件</option>
            <option value="trace">执行过程</option>
            <option value="system">系统与错误</option>
          </select>
          {members.length > 1 && (
            <select aria-label="按成员筛选" value={teamMemberFilter} onChange={(e) => onTeamMemberFilter(e.target.value)}>
              <option value="">全部成员</option>
              {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          )}
          {searching && (
            <>
              {historyButton}
              <span aria-live="polite">{data.count ? match + 1 : 0} / {data.count}</span>
              <button disabled={!data.count} title="上一条 (Shift+Enter)" onClick={() => onNavigate(-1)}>↑</button>
              <button disabled={!data.count} title="下一条 (Enter)" onClick={() => onNavigate(1)}>↓</button>
            </>
          )}
          <button type="button" className="chat-search-close" title="关闭搜索 (Esc)" onClick={onCloseSearch}><Icon name="x" /></button>
        </div>
      )}

      {!searchOpen && (typeFilter || teamMemberFilter || pairFilter) && (
        <div className="chat-filter-tags" aria-label="当前聊天筛选">
          {typeFilter && (
            <button type="button" onClick={() => onTypeFilter('')} aria-label="清除消息类型筛选">
              {({ message: '消息', attachment: '含附件', inbox: '用户收件', trace: '执行过程', system: '系统与错误' } as Record<string, string>)[typeFilter]} <Icon name="x" className="ico-xs" />
            </button>
          )}
          {teamMemberFilter && (
            <button type="button" onClick={() => onTeamMemberFilter('')} aria-label="清除成员筛选">
              {filtered?.name ?? '成员'} <Icon name="x" className="ico-xs" />
            </button>
          )}
          {pairFilter && onClearPairFilter && (
            <button type="button" onClick={onClearPairFilter} aria-label="清除协作对聚光灯筛选">
              聚焦：{pairFilterLabel ?? `${pairFilter[0]} ↔ ${pairFilter[1]}`} <Icon name="x" className="ico-xs" />
            </button>
          )}
        </div>
      )}

      <div className="feed-wrap">
        <div className="scroll" id="feed" ref={feedRef} onScroll={onScroll}>
          <div className="feed-col" ref={content}>
            {!searching && !start && historyButton}
            {!searching && start > 0 && (
              <button className="load-history" onClick={onLoadOlder}>
                ↑ 加载更早的 {Math.min(60, start)} 条消息
              </button>
            )}
            <RecipientActivity.Provider value={recipientActivity}>
              {data.content}
              {data.renderPage?.(start, end)}
            </RecipientActivity.Provider>
            {!searching && end < data.count && <button className="load-history" onClick={onLoadNewer}>加载较新的消息 ↓</button>}
            {end >= data.count && data.feedback}
            {!data.count && !data.content && !data.feedback && (
              <div className="sys-pill-row">
                <span>{searching || hasActiveFilter ? '没有匹配的聊天记录' : '暂无消息'}</span>
              </div>
            )}
          </div>
        </div>

        {showTurnNavigator && milestones && (
          <nav className="turn-navigator" aria-label="会话里程碑导航">
            {milestones.slice(-18).map((ms, idx) => {
              const kindCls = ms.kind === 'user' ? 'is-user' : 'is-message';
              const inWindow = visibleKeysSet.has(ms.key);
              return (
                <button
                  key={ms.key}
                  type="button"
                  className={`turn-nav-dot ${kindCls} ${inWindow && idx === milestones.slice(-18).length - 1 && !away ? 'is-active' : ''}`}
                  data-tip={ms.tip}
                  title={ms.tip}
                  aria-label={ms.tip}
                  onClick={() => onJumpToEntry(ms.key)}
                />
              );
            })}
          </nav>
        )}

        {!searching && (away || showAttentionPill || canReturnFromJump) && (
          <div className="corner-anchor-stack">
            {showAttentionPill && (
              <button
                type="button"
                className="corner-attention-pill"
                title={data.attentionLabel ?? '定位需关注消息'}
                onClick={jumpToAttention}
              >
                <span className="corner-attention-mark">!</span>
                <span>{data.attentionLabel ?? '需关注'}</span>
              </button>
            )}
            {away && (
              <button type="button" className="scroll-bottom-pill" onClick={scrollToBottom}>
                <Icon name="down" />{unread > 0 ? `${unread} 条新消息` : '回到底部'}
              </button>
            )}
            {canReturnFromJump && (
              <button type="button" className="return-jump-pill" onClick={onReturnFromJump}>
                返回刚才位置
              </button>
            )}
          </div>
        )}
      </div>

      <div id="reply">{data.composer}</div>
    </section>
  );
}
