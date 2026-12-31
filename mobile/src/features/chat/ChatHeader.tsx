import { useEffect, useState } from 'react';
import { type MemberStatus, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual, type MemberVisual } from '@claw-web/lib/avatars';
import { actorLabel, resolveMemberTone, uiTerm } from '@claw-web/lib/format';
import { memberToRoomId } from '@claw-web/lib/chatModel';
import { ConnectionNotice } from '../connection/ConnectionNotice';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon } from '@claw-web/components/Icons';
import { SessionTelemetryBar } from '../../components/SessionTelemetryBar';
import type { ChatRoomId } from '../../components/MemberListScreen';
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
  onlyAttachments: boolean;
  onToggleAttachmentFilter: () => void;
  canSend: boolean;
  stopping: boolean;
  activeRun: boolean;
  confirmStop: 'member' | 'run' | null;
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
  onlyAttachments,
  onToggleAttachmentFilter,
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
  const [actionsOpen, setActionsOpen] = useState(false);
  useEffect(() => {
    if (!switcherOpen && !actionsOpen) return;
    const dismiss = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setActionsOpen(false);
      setSwitcherOpen(false);
    };
    window.addEventListener('android-back', dismiss, true);
    return () => window.removeEventListener('android-back', dismiss, true);
  }, [switcherOpen, actionsOpen]);

  const rId = rootId(view);
  const roomMember = memberId ? view.members[memberId] : undefined;
  const tone = resolveMemberTone(view, roomMember);
  const waitingFor = tone === 'peer-wait' ? roomMember?.waitState?.waitingFor : undefined;
  const canRetryMember = Boolean(
    memberId
    && roomMember?.retryable === true
    && onRetryMinion,
  );
  const canStopMember = Boolean(
    memberId
    && roomMember
    && view.status === 'running'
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
            onClick={() => { setActionsOpen(false); setSwitcherOpen(v => !v); }}
            aria-expanded={switcherOpen}
            aria-label={`快速切换房间（当前：${roomTitle}，${roomSub}）`}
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
                tone={tone}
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
                tone={tone}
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
          <button type="button" className={`nav-icon-btn ${searchOpen ? 'is-on' : ''}`}
            aria-label="搜索消息" aria-expanded={searchOpen}
            onClick={() => { setActionsOpen(false); setSwitcherOpen(false); onToggleSearch(); }}>
            <Icon name="search" className="ico-xs" />
          </button>
          <button type="button" className={`nav-icon-btn ${actionsOpen ? 'is-on' : ''}`}
            aria-label="更多会话操作" aria-expanded={actionsOpen}
            onClick={() => { setSwitcherOpen(false); setActionsOpen(v => !v); }}>
            <Icon name="more" />
          </button>
        </div>
      </header>

      {actionsOpen && (
        <div className="chat-actions" role="group" aria-label="会话操作">
          {onOpenArtifacts && (
            <button type="button" onClick={onOpenArtifacts}>
              <Icon name="folder" className="ico-xs" />工作区文件{touchedFileCount > 0 && ` · ${touchedFileCount} 个变更`}
            </button>
          )}
          {room !== 'dm' && (
            <button type="button" aria-pressed={showTraces} onClick={() => { setActionsOpen(false); onToggleTraces(); }}>
              <Icon name={showTraces ? 'eye' : 'eyeOff'} className="ico-xs" />{showTraces ? '隐藏执行过程' : '显示执行过程'}
            </button>
          )}
          {canRetryMember && (
            <button type="button" disabled={!canSend || stopping} onClick={() => { setActionsOpen(false); onRetryMinion?.(); }}>
              <Icon name="refresh" className="ico-xs" />原地重试 {roomTitle}
            </button>
          )}
          {canStopMember && (
            <button type="button" className="danger" disabled={!canSend || stopping} onClick={() => { setActionsOpen(false); onStopMinion?.(); }}>
              <Icon name="pause" className="ico-xs" />仅停止 {roomTitle}
            </button>
          )}
          {activeRun && (
            <button type="button" className="danger" disabled={!canSend || stopping} onClick={() => { setActionsOpen(false); onRequestStopRun(); }}>
              <Icon name="stop" className="ico-xs" />停止整个会话
            </button>
          )}
        </div>
      )}

      {waitingFor && !switcherOpen && !actionsOpen && onSwitchRoom && (
        <div className="room-quick-strip wait-links" role="navigation" aria-label="正在等候的成员">
          <span>{roomMember?.waitState?.mode === 'any' ? '等任一' : '等待'}</span>
          {waitingFor.map(id => {
            const target = memberToRoomId(id, rId);
            return target && view.members[id] && (
              <button key={id} type="button" className="room-quick-pill" onClick={() => onSwitchRoom(target as ChatRoomId)}>
                {actorLabel(view, id)} <Icon name="right" className="ico-xs" />
              </button>
            );
          })}
        </div>
      )}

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

      <ConnectionNotice status={connectionStatus} onRetry={onRetryConnect} />

      {confirmStop && activeRun && (
        <div className="confirm-strip" role="alert">
          <span>{confirmStop === 'member' ? `仅停止 ${roomTitle}？` : '确认停止整个会话？'}</span>
          <div className="confirm-strip-actions">
            <button type="button" className="btn-danger-sm"
              disabled={stopping || !canSend || (confirmStop === 'member' && !canStopMember)} onClick={onConfirmStopRun}>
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
              placeholder="搜索消息、附件名或说明"
              value={query}
              onChange={event => onChangeQuery(event.target.value)}
            />
            {query && (
              <button type="button" className="input-clear" onClick={() => onChangeQuery('')} aria-label="清空搜索">
                <Icon name="x" className="ico-xs" />
              </button>
            )}
          </div>
          <button type="button" className="mobile-att-filter" aria-pressed={onlyAttachments} onClick={onToggleAttachmentFilter}>
            仅附件
          </button>
        </div>
      )}
    </>
  );
}
