import { useState } from 'react';
import { type MemberStatus, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual, type MemberVisual } from '@claw-web/lib/avatars';
import { uiTerm } from '@claw-web/lib/format';
import { Avatar } from '../Avatar';
import { Icon } from '../Icons';
import { SessionTelemetryBar } from '../SessionTelemetryBar';
import type { ChatRoomId } from '../MemberListScreen';
import type { ConnectionStatus } from '../../types/lan';

export interface ChatHeaderProps {
  view: RunView;
  room: ChatRoomId;
  roomTitle: string;
  roomSub: string;
  roomStatus?: MemberStatus;
  visual: MemberVisual | null;
  memberId?: string;
  touchedFileCount: number;
  showTraces: boolean;
  searchOpen: boolean;
  query: string;
  canSend: boolean;
  stopping: boolean;
  activeRun: boolean;
  confirmStop: boolean;
  connectionStatus: ConnectionStatus;
  onBack: () => void;
  onSwitchRoom?: (nextRoom: ChatRoomId) => void;
  onOpenArtifacts?: () => void;
  onToggleTraces: () => void;
  onToggleSearch: () => void;
  onChangeQuery: (query: string) => void;
  onRetryMinion?: () => void;
  onStopMinion?: () => void;
  onRequestStopRun: () => void;
  onCancelStopRun: () => void;
  onConfirmStopRun: () => void;
  onRetryConnect?: () => void;
}

export function ChatHeader({
  view,
  room,
  roomTitle,
  roomSub,
  roomStatus,
  visual,
  memberId,
  touchedFileCount,
  showTraces,
  searchOpen,
  query,
  canSend,
  stopping,
  activeRun,
  confirmStop,
  connectionStatus,
  onBack,
  onSwitchRoom,
  onOpenArtifacts,
  onToggleTraces,
  onToggleSearch,
  onChangeQuery,
  onRetryMinion,
  onStopMinion,
  onRequestStopRun,
  onCancelStopRun,
  onConfirmStopRun,
  onRetryConnect,
}: ChatHeaderProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);

  const rId = rootId(view);
  const roomMember = memberId ? view.members[memberId] : undefined;
  const canRetryMember = Boolean(
    memberId
    && roomMember
    && (
      roomMember.status === 'failed'
      || (roomMember.status === 'idle' && (view.status === 'stopped' || roomMember.usage.total > 0 || view.items.length > 0))
    )
    && onRetryMinion,
  );
  const canStopMember = Boolean(
    memberId
    && roomMember
    && (roomMember.status === 'running' || roomMember.status === 'retry' || roomMember.status === 'queued')
    && onStopMinion,
  );

  const quickRooms: Array<{ id: ChatRoomId; label: string; active: boolean; working?: boolean; face?: string }> = [
    { id: 'dm', label: uiTerm('inbox'), active: room === 'dm' },
    { id: 'team', label: uiTerm('group'), active: room === 'team' },
  ];
  for (const id of view.order) {
    const m = view.members[id];
    if (!m || m.status === 'retired') continue;
    const isRootMember = id === rId;
    const targetRoom: ChatRoomId = isRootMember ? 'root' : `member:${id}`;
    const vis = resolveMemberVisual(view, m, isRootMember);
    quickRooms.push({
      id: targetRoom,
      label: isRootMember ? uiTerm('root') : m.name,
      active: room === targetRoom,
      working: m.status === 'running' || m.status === 'retry',
      face: vis.face,
    });
  }

  return (
    <>
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={onBack} aria-label="返回成员列表">
          <Icon name="back" />
        </button>

        {onSwitchRoom ? (
          <button
            type="button"
            className={`chat-head-id is-switchable ${switcherOpen ? 'is-open' : ''}`}
            onClick={() => setSwitcherOpen(v => !v)}
            aria-expanded={switcherOpen}
            aria-label={`快速切换房间（当前：${roomTitle}）`}
          >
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
              <strong className="nav-title-with-chev">
                <span>{roomTitle}</span>
                <Icon name={switcherOpen ? 'up' : 'down'} className="ico-xs title-chev" />
              </strong>
              <small>{roomSub}</small>
            </div>
          </button>
        ) : (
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
        )}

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
              onClick={onToggleTraces}
              aria-label={showTraces ? '隐藏执行过程' : '显示执行过程'}
            >
              <Icon name={showTraces ? 'eye' : 'eyeOff'} className="ico-xs" />
            </button>
          )}
          <button
            type="button"
            className={`nav-icon-btn ${searchOpen ? 'is-on' : ''}`}
            onClick={onToggleSearch}
            aria-label="搜索消息"
          >
            <Icon name="search" className="ico-xs" />
          </button>
          {canRetryMember && (
            <button
              type="button"
              className="nav-icon-btn"
              disabled={!canSend || stopping}
              onClick={onRetryMinion}
              aria-label={`原地重试 ${roomTitle}`}
            >
              <Icon name="refresh" className="ico-xs" />
            </button>
          )}
          {canStopMember ? (
            <button
              type="button"
              className="nav-stop-btn"
              disabled={!canSend || stopping}
              onClick={onStopMinion}
              aria-label={`仅停止 ${roomTitle}`}
            >
              <Icon name="stop" className="ico-xs" />
            </button>
          ) : activeRun && !confirmStop && (
            <button
              type="button"
              className="nav-stop-btn"
              disabled={!canSend || stopping}
              onClick={onRequestStopRun}
              aria-label="停止运行"
            >
              <Icon name="stop" className="ico-xs" />
            </button>
          )}
        </div>
      </header>

      {switcherOpen && onSwitchRoom && (
        <div className="room-quick-strip" role="navigation" aria-label="房间快切条">
          {quickRooms.map(item => (
            <button
              key={item.id}
              type="button"
              className={`room-quick-pill ${item.active ? 'is-active' : ''}`}
              onClick={() => {
                setSwitcherOpen(false);
                if (item.id !== room) onSwitchRoom(item.id);
              }}
            >
              {item.working && <i className="room-quick-dot" aria-hidden="true" />}
              {item.face && <span className="room-quick-face">{item.face}</span>}
              <span>{item.label}</span>
            </button>
          ))}
        </div>
      )}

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
            <button type="button" className="btn-danger-sm" disabled={stopping} onClick={onConfirmStopRun}>
              {stopping ? '停止中…' : '确认停止'}
            </button>
            <button type="button" className="btn-ghost-sm" onClick={onCancelStopRun}>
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
              onChange={event => onChangeQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="input-clear" onClick={() => onChangeQuery('')} aria-label="清空搜索">
                <Icon name="x" className="ico-xs" />
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
