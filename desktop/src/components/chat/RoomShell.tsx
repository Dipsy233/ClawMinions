import React from 'react';
import { Icon } from '../Icons';
import type { Conversation } from './types';

/**
 * Presentational room shell: header, member filter strip, in-room search bar,
 * scroll container and the unread pill.
 *
 * Holds no state and knows nothing about demo vs live data; the caller supplies
 * the already-built {@link Conversation} plus the few shell-level controls.
 */
export interface RoomShellProps {
  data: Conversation;
  inbox: boolean;
  group: boolean;
  status: string;
  hasActivity: boolean;
  searchOpen: boolean;
  searchQuery: string;
  onSearchQuery: (value: string) => void;
  onCloseSearch: () => void;
  onOpenSearch: () => void;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  tracesEnabled: boolean;
  onToggleTraces: () => void;
  profileExpanded: boolean;
  onToggleProfile: () => void;
  teamMemberFilter: string;
  onTeamMemberFilter: (id: string) => void;
  onSelectRoom: (room: string) => void;
  feedRef: React.RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  scrollToBottom: () => void;
  away: boolean;
  unread: number;
}

export function RoomShell(props: RoomShellProps) {
  const {
    data, inbox, group, status, hasActivity,
    searchOpen, searchQuery, onSearchQuery, onCloseSearch, onOpenSearch, searchInputRef,
    tracesEnabled, onToggleTraces, profileExpanded, onToggleProfile,
    teamMemberFilter, onTeamMemberFilter, onSelectRoom,
    feedRef, onScroll, scrollToBottom, away, unread,
  } = props;
  const { members, name, profile, pending, answering } = data;
  const filtered = members.find((m) => m.id === teamMemberFilter);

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
                title="成员资料" aria-expanded={profileExpanded} onClick={onToggleProfile}>
                <Icon name="user" /><span>资料</span>
              </button>
            )}
            {!inbox && (
              <button type="button" className={`pane-tool-btn ${tracesEnabled ? 'on' : ''}`}
                title="显示或隐藏思考与工具调用" aria-pressed={tracesEnabled} onClick={onToggleTraces}>
                <Icon name="terminal" /><span>过程</span>
              </button>
            )}
            <button type="button" className={`pane-tool-btn ${searchOpen ? 'on' : ''}`}
              title="搜索聊天记录 (Ctrl+F)" aria-expanded={searchOpen}
              onClick={() => (searchOpen ? onCloseSearch() : onOpenSearch())}>
              <Icon name="search" />
            </button>
          </div>
        </div>
        {profileExpanded && <div className="profile-detail">{profile}</div>}
        {group && members.length > 0 && (
          <div className="team-members-strip" aria-label="按成员筛选消息">
            <button type="button" className={`team-chip ${!filtered ? 'on' : ''}`}
              aria-pressed={!filtered} onClick={() => onTeamMemberFilter('')}>全部</button>
            {members.map((m) => (
              <button type="button" key={m.id} aria-pressed={filtered === m}
                className={`team-chip ${filtered === m ? 'on' : ''} ${m.retired ? 'gone' : ''}`}
                title={`筛选 ${m.name} 的消息`} onClick={() => onTeamMemberFilter(filtered === m ? '' : m.id)}>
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
              onChange={(e) => onSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  e.stopPropagation();
                  onCloseSearch();
                }
              }}
            />
            {searchQuery && <span aria-live="polite">{data.count} 条</span>}
            <button type="button" className="chat-search-close" title="关闭搜索 (Esc)" onClick={onCloseSearch}>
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
          <div className="scroll" id="feed" ref={feedRef} onScroll={onScroll}>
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
