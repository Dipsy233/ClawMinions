import React, { useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../Icons';
import type { MessageFilter } from '../../lib/chatModel';
import type { Conversation } from './types';

export interface RoomShellProps {
  data: Conversation;
  inbox: boolean;
  group: boolean;
  status: string;
  hasActivity: boolean;
  disconnected: boolean;
  searchOpen: boolean;
  searchQuery: string;
  onSearchQuery: (value: string) => void;
  onCloseSearch: () => void;
  onOpenSearch: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  tracesEnabled: boolean;
  onToggleTraces: () => void;
  systemEnabled: boolean;
  onToggleSystem: () => void;
  profileExpanded: boolean;
  onToggleProfile: () => void;
  overviewExpanded: boolean;
  onToggleOverview: () => void;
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
  onLoadOlder: () => void;
  onLoadNewer: () => void;
  match: number;
  onNavigate: (delta: number) => void;
  onJumpToEntry: (key: string) => void;
  onReturnFromJump: () => void;
  canReturnFromJump: boolean;
}

const labels: Record<string, string> = {
  running: '执行',
  retry: '重试',
  waiting: '等待',
  queued: '排队',
  idle: '休眠',
  done: '完成',
  failed: '失败',
  retired: '已离开',
};

export function RoomShell(props: RoomShellProps) {
  const {
    data, inbox, group, status, hasActivity, disconnected,
    searchOpen, searchQuery, onSearchQuery, onCloseSearch, onOpenSearch, searchInputRef,
    tracesEnabled, onToggleTraces, systemEnabled, onToggleSystem, profileExpanded, onToggleProfile, overviewExpanded, onToggleOverview,
    typeFilter, onTypeFilter, teamMemberFilter, onTeamMemberFilter,
    pairFilter, pairFilterLabel, onClearPairFilter,
    onSelectRoom, feedRef, onScroll, scrollToBottom, away, unread,
    start, end, onLoadOlder, onLoadNewer, match, onNavigate, onJumpToEntry, onReturnFromJump, canReturnFromJump,
  } = props;
  const { members, milestones, name, profile, pending, answering } = data;
  const filtered = members.find((m) => m.id === teamMemberFilter);
  const content = useRef<HTMLDivElement>(null);
  const searching = Boolean(searchQuery.trim());
  const hasActiveFilter = Boolean(typeFilter || teamMemberFilter || pairFilter);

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
  const active = members.filter((m) => !m.retired);
  const counts = active.reduce<Record<string, number>>((sum, m) => {
    const label = labels[m.state] ?? m.state;
    sum[label] = (sum[label] ?? 0) + 1;
    return sum;
  }, {});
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

  const focusTitle = data.statusBadge ?? (
    data.statusTone === 'working' ? '工作中'
      : data.statusTone === 'waiting' ? '需你参与'
        : data.statusTone === 'peer-wait' ? '协同等待'
          : data.statusTone === 'done' ? '已完成'
            : data.statusTone === 'stopped' ? '已停止'
              : '待命'
  );

  const visibleKeysSet = new Set(data.keys.slice(start, end));
  const showTurnNavigator = Boolean(
    !searching &&
    milestones &&
    milestones.length >= 2 &&
    data.count >= 6,
  );

  return (
    <section id="chat" aria-label={name}>
      <div className="pane-head">
        {!inbox && <button className="back-btn" title="返回我的消息" onClick={() => onSelectRoom('dm')}><Icon name="back" /></button>}
        {data.avatar}
        <div className="chat-title">
          <strong className="name" title={name}>{name}</strong>
          {hasActivity ? (
            <button type="button" className="team-activity-bar" title={`${status}，点击查看`} onClick={() => onSelectRoom(members.length > 1 ? 'team' : 'root')}>
              <span className="team-chip-dot working" /><span className="meta">{status}</span><Icon name="right" className="ico-xs" />
            </button>
          ) : (
            <span className="meta" title={status}>{status}</span>
          )}
        </div>
        <div className="pane-head-actions">
          {data.headerActions}
          {members.length > 1 && <button className={`pane-tool-btn ${overviewExpanded ? 'on' : ''}`} aria-expanded={overviewExpanded} title="团队概览" onClick={onToggleOverview}><Icon name="group" /><span>团队</span></button>}
          {profile && <button type="button" className={`pane-tool-btn ${profileExpanded ? 'on' : ''}`} title="成员资料" aria-expanded={profileExpanded} onClick={onToggleProfile}><Icon name="user" /><span>资料</span></button>}
          {!inbox && <button type="button" className={`pane-tool-btn ${tracesEnabled ? 'on' : ''}`} title="显示或隐藏思考与工具调用" aria-pressed={tracesEnabled} onClick={onToggleTraces}><Icon name="terminal" /><span>过程</span></button>}
          <button type="button" className={`pane-tool-btn ${!systemEnabled ? 'on' : ''}`} title={systemEnabled ? '屏蔽错误与警告' : '显示错误与警告'} aria-pressed={!systemEnabled} onClick={onToggleSystem}><Icon name={systemEnabled ? 'volume' : 'volumeOff'} /><span>{systemEnabled ? '警告' : '已屏蔽'}</span></button>
          <button type="button" className={`pane-tool-btn ${searchOpen ? 'on' : ''}`} title="搜索聊天记录 (Ctrl+F)" aria-expanded={searchOpen} onClick={() => (searchOpen ? onCloseSearch() : onOpenSearch())}><Icon name="search" /></button>
        </div>
      </div>

      {data.statusDetail && (
        <div className={`focus-strip ${data.statusTone ?? 'idle'}`} role="status">
          <span className="focus-dot" aria-hidden="true" />
          <strong className="focus-badge">{focusTitle}</strong>
          <span className="focus-detail" title={data.statusDetail}>{data.statusDetail}</span>
          {(data.touchedFileCount ?? 0) > 0 && data.onOpenFirstFile && (
            <button type="button" className="focus-file-chip" onClick={data.onOpenFirstFile} title="打开最新变更文件差异">
              <Icon name="file" className="ico-xs" />
              <span>{data.touchedFileCount} 个变更文件</span>
            </button>
          )}
          {data.statusAction}
          {data.statusTone === 'waiting' && pending && !answering && <button type="button" className="focus-action" onClick={() => onSelectRoom('dm')}>回答 {pending}</button>}
          {data.statusTone === 'peer-wait' && !group && <button type="button" className="focus-action" onClick={() => onSelectRoom('team')}>查看群聊</button>}
          {data.statusTone === 'done' && !inbox && <button type="button" className="focus-action" onClick={() => onSelectRoom('dm')}>查看交付</button>}
        </div>
      )}

      {overviewExpanded && members.length > 1 && (
        <div className="team-overview" aria-label="团队运行概览">
          <div className="overview-summary">
            <strong>{active.length} 位成员</strong>
            <span>
              {disconnected
                ? '连接已断开，以下是最后收到的状态'
                : Object.entries(counts).map(([label, count]) => `${count} ${label}`).join(' · ')}
            </span>
          </div>
          <div className="overview-members" role="tree" aria-label="团队成员树">
            {members.map((m) => {
              const depth = m.depth ?? 0;
              const sleepTag = m.zeroTokSleeping ? '0 tok 休眠' : (labels[m.state] ?? m.state);
              const activityLine = m.waitProgress
                ? m.waitProgress
                : m.zeroTokSleeping
                  ? '0 tok 休眠 · 收到新消息自动唤醒'
                  : m.state === 'idle'
                    ? '已休眠 · 收到新消息后自动唤醒'
                    : m.activity;
              return (
                <button
                  key={m.id}
                  className={m.retired ? 'gone' : ''}
                  style={depth > 0 ? { paddingLeft: `${12 + Math.min(depth, 3) * 14}px` } : undefined}
                  onClick={() => onSelectRoom(m.room)}
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-label={`${m.name} · ${sleepTag}`}
                >
                  <strong>
                    {depth > 0 && <span className="overview-tree-branch" aria-hidden="true">└</span>}
                    <span className="overview-avatar" aria-hidden="true">{m.name.trim().slice(0, 1) || '?'}</span>
                    <span className={`team-chip-dot ${!disconnected && m.working ? 'working' : ''}`} />
                    {m.name}
                    {m.roleBadge && <span className="chat-role-badge">{m.roleBadge}</span>}
                    <small>{sleepTag}</small>
                  </strong>
                  <span title={activityLine}>
                    {m.parentName && depth > 0 ? `上级 ${m.parentName} · ` : ''}
                    {activityLine}
                  </span>
                  {m.lastAt && (
                    <time title={new Date(m.lastAt).toLocaleString()}>
                      最近活动 {new Date(m.lastAt).toLocaleTimeString('zh-CN', { hour12: false })}
                    </time>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {profileExpanded && <div className="profile-detail">{profile}</div>}

      {group && members.length > 0 && (
        <div className="team-members-strip" aria-label="按成员筛选消息">
          <button
            className={`team-chip ${!filtered && !pairFilter ? 'on' : ''}`}
            aria-pressed={!filtered && !pairFilter}
            onClick={() => {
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
              title={`筛选 ${m.name} 的消息`}
              onClick={() => onTeamMemberFilter(filtered === m ? '' : m.id)}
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
            <option value="deliver">交付</option>
            <option value="trace">执行过程</option>
            <option value="system">系统与错误</option>
          </select>
          {members.length > 1 && !group && (
            <select aria-label="按成员筛选" value={teamMemberFilter} onChange={(e) => onTeamMemberFilter(e.target.value)}>
              <option value="">全部成员</option>
              {members.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          )}
          {searching && (
            <>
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
              {({ message: '消息', deliver: '交付', trace: '执行过程', system: '系统与错误' } as Record<string, string>)[typeFilter]} <Icon name="x" className="ico-xs" />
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

      {pending && !answering && (
        <button type="button" className="ask-banner" onClick={() => onSelectRoom('dm')}>
          <Icon name="reply" /><span>{pending} 等你回复</span><Icon name="right" className="ico-xs" />
        </button>
      )}

      <div className="feed-wrap">
        <div className="scroll" id="feed" ref={feedRef} onScroll={onScroll}>
          <div className="feed-col" ref={content}>
            {!searching && start > 0 && (
              <button className="load-history" onClick={onLoadOlder}>
                ↑ 加载更早的 {Math.min(60, start)} 条消息
              </button>
            )}
            {data.content}
            {data.renderPage?.(start, end)}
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
              const kindCls = ms.kind === 'deliver' ? 'is-deliver' : ms.kind === 'ask' ? 'is-ask' : 'is-user';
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
