import { useMemo, useState } from 'react';
import { type MemberStatus, type RunView, rootId } from '@claw-view';
import { resolveMemberVisual } from '@claw-web/lib/avatars';
import {
  countRoomUnread,
  dedupeViewItems,
  formatRoomPreviewLine,
  getAskerMemberRoomId,
  getRoomLastPreview,
} from '@claw-web/lib/chatModel';
import {
  actorLabel,
  memberStatusText,
  resolveMemberTone,
  uiTerm,
  type SemanticMemberTone,
} from '@claw-web/lib/format';
import { buildMobileDraftKey, useMobileDrafts } from '../lib/mobileDrafts';
import { useMobileSettings } from '../lib/settings';
import { Avatar, type AvatarProps } from './Avatar';
import { Icon } from './Icons';
import { SessionTelemetryBar } from './SessionTelemetryBar';

export type ChatRoomId = 'dm' | 'team' | 'root' | `member:${string}`;

export interface MemberListScreenProps {
  view: RunView;
  draftScope: string;
  connectionStatus?: 'disconnected' | 'connecting' | 'connected' | 'reconnecting' | 'unauthorized';
  seenSeqByRoom: Record<string, number>;
  replayFloorSeq: number;
  canControl: boolean;
  switchingSession: boolean;
  onBackToHistory: () => void;
  onSelectRoom: (room: ChatRoomId) => void;
  onOpenArtifacts: () => void;
  onOpenSettings: () => void;
  onRetryConnect?: () => void;
  onStop: () => Promise<void>;
}

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

const RUN_STATUS_TEXT: Record<RunView['status'], string> = {
  idle: '待命',
  running: '执行中',
  waiting: '等待回复',
  completed: '已交付',
  stopped: '已停止',
};

interface ContactRow {
  id: ChatRoomId;
  name: string;
  aliases?: string;
  model?: string;
  avatar: AvatarProps;
  preview: string;
  draftText?: string;
  liveActivity?: string;
  stateBadge?: string;
  tone?: SemanticMemberTone;
  time: string;
  status?: MemberStatus;
  asking?: boolean;
  unread: number;
  retired?: boolean;
}

export function MemberListScreen({
  view,
  draftScope,
  connectionStatus = 'connected',
  seenSeqByRoom,
  replayFloorSeq,
  canControl,
  switchingSession,
  onBackToHistory,
  onSelectRoom,
  onOpenArtifacts,
  onOpenSettings,
  onRetryConnect,
  onStop,
}: MemberListScreenProps) {
  const [query, setQuery] = useState('');
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const drafts = useMobileDrafts();
  const { settings } = useMobileSettings();

  const items = useMemo(() => dedupeViewItems(view.items), [view.items, view.items.length, view.seq]);
  const rId = rootId(view);
  const peers = view.order.filter(id => id !== rId && view.members[id]);
  const touchedFiles = useMemo(
    () => [...new Set(Object.values(view.members).flatMap(m => m.touchedFiles))],
    [view.members, view.seq],
  );

  const question = view.status === 'waiting' ? view.question : undefined;
  const askerRoom = question ? (getAskerMemberRoomId(view) as ChatRoomId) : undefined;
  const activeRun = view.status === 'running' || view.status === 'waiting';

  const rows = useMemo<ContactRow[]>(() => {
    const latest = (room: ChatRoomId, fallback: string) => {
      const last = getRoomLastPreview(view, room, items);
      return {
        preview: last ? formatRoomPreviewLine(view, room, last) : fallback,
        time: last ? clock.format(last.at) : '',
      };
    };

    const unreadFor = (room: ChatRoomId) =>
      countRoomUnread(view, room, Math.max(replayFloorSeq, seenSeqByRoom[room] ?? -1), items);

    const draftFor = (room: ChatRoomId) => {
      const draft = drafts[buildMobileDraftKey(view.runId, room, draftScope)];
      return [draft?.attachments?.length ? `[图片 ×${draft.attachments.length}]` : '', draft?.text || (draft?.replyTo ? `回复 @${draft.replyTo.senderName}` : '')]
        .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    };

    const dmLatest = latest('dm', '发一条消息，开始协作');
    const list: ContactRow[] = [
      {
        id: 'dm',
        name: uiTerm('inbox'),
        aliases: '私聊 收件箱 给我 我的消息',
        avatar: { kind: 'dm' },
        preview: question ? `${actorLabel(view, question.actorId ?? rId)}：${question.text}` : dmLatest.preview,
        draftText: draftFor('dm'),
        time: question ? clock.format(question.at) : dmLatest.time,
        asking: Boolean(question),
        unread: unreadFor('dm'),
      },
      {
        id: 'team',
        name: uiTerm('group'),
        aliases: '群聊 协作 全队 团队群聊',
        avatar: { kind: 'group' },
        ...latest('team', peers.length ? `${peers.length + 1} 位成员协作中` : '团队协作动态与群消息'),
        draftText: draftFor('team'),
        unread: unreadFor('team'),
      },
    ];

    const memberIds = rId ? [rId, ...peers] : [undefined, ...peers];
    for (const id of memberIds) {
      const isRoot = id === rId;
      const member = id ? view.members[id] : undefined;
      const room: ChatRoomId = isRoot ? 'root' : `member:${id!}`;
      const visual = resolveMemberVisual(view, member, isRoot);
      const asking = room === askerRoom;
      let status: MemberStatus = member?.status ?? 'idle';
      if (asking) status = 'waiting';
      else if (isRoot && view.status === 'completed') status = 'done';
      else if (isRoot && view.status === 'stopped') status = 'failed';
      const activity = member ? memberStatusText(view, member) : '待命 · 发消息启动任务';
      const tone = resolveMemberTone(view, member, asking);
      const stateBadge =
        asking ? '等你拍板'
          : tone === 'running' ? '工作中'
            : tone === 'peer-wait' ? '协同等待'
              : tone === 'queued' ? '排队'
                : tone === 'retry' ? '重试中'
                  : tone === 'failed' ? '异常'
                    : tone === 'done' ? '已交付'
                      : '休眠待命';
      const last = latest(room, '');

      list.push({
        id: room,
        name: isRoot ? uiTerm('root') : member!.name,
        aliases: isRoot ? `orchestrator 总控 领队 ${id ?? ''}` : id,
        model: member?.model,
        avatar: {
          face: visual.face,
          cls: visual.cls,
          dim: visual.dimmed,
          status,
          tone,
          pulse: status === 'running' || status === 'retry',
        },
        status,
        tone,
        liveActivity: asking && question ? question.text : activity,
        stateBadge,
        asking,
        time: asking && question ? clock.format(question.at) : last.time,
        preview: last.preview,
        draftText: draftFor(room),
        unread: unreadFor(room),
        retired: status === 'retired',
      });
    }

    return list;
  }, [
    view,
    items,
    rId,
    peers,
    question,
    askerRoom,
    seenSeqByRoom,
    replayFloorSeq,
    drafts,
    draftScope,
    settings.wordStyle,
    settings.language,
    settings.avatarPreset,
  ]);

  const needle = query.trim().toLowerCase();
  const filtered = rows.filter(
    row => !needle || [row.name, row.id, row.aliases, row.preview].some(f => f?.toLowerCase().includes(needle)),
  );
  const channelRows = filtered.filter(row => !row.status);
  const memberRows = filtered.filter(row => Boolean(row.status));
  const workingCount = memberRows.filter(row => row.tone === 'running' || row.tone === 'retry').length;
  const waitingPeerCount = memberRows.filter(row => row.tone === 'peer-wait').length;
  const queuedCount = memberRows.filter(row => row.tone === 'queued').length;

  async function handleConfirmStop() {
    if (stopping || !canControl) return;
    setStopping(true);
    try {
      await onStop();
      setConfirmStop(false);
    } finally {
      setStopping(false);
    }
  }

  function renderRow(row: ContactRow) {
    return (
      <button
        key={row.id}
        type="button"
        className={`im-row ${row.retired ? 'is-gone' : ''} ${row.tone ? `is-tone-${row.tone}` : ''}`}
        onClick={() => onSelectRoom(row.id)}
      >
        <Avatar {...row.avatar} />
        <span className="im-row-body">
          <span className="im-row-top">
            <strong className="im-row-name">{row.name}</strong>
            {row.model && <small className="im-row-model">{row.model}</small>}
            {row.time && <time className="im-row-time">{row.time}</time>}
          </span>
          {row.liveActivity ? (
            <>
              <span className="im-row-intent-line">
                {row.stateBadge && <em className={`im-intent-pill tone-${row.tone ?? 'idle'}`}>{row.stateBadge}</em>}
                <span className="im-intent-text">{row.liveActivity}</span>
                {row.unread > 0 && (
                  <span className="im-unread" aria-label={`${row.unread} 条未读`}>
                    {row.unread > 99 ? '99+' : row.unread}
                  </span>
                )}
              </span>
              {row.draftText ? (
                <span className="im-row-sub-preview">
                  <em className="im-tag-draft">[草稿]</em>
                  {row.draftText}
                </span>
              ) : row.preview && row.preview !== row.liveActivity && !row.asking ? (
                <span className="im-row-sub-preview">{row.preview}</span>
              ) : null}
            </>
          ) : (
            <span className="im-row-bottom">
              <span className="im-row-preview">
                {row.asking && <em className="im-tag-ask">待回复</em>}
                {row.draftText ? (
                  <>
                    <em className="im-tag-draft">[草稿]</em>
                    {row.draftText}
                  </>
                ) : (
                  row.preview
                )}
              </span>
              {row.unread > 0 && (
                <span className="im-unread" aria-label={`${row.unread} 条未读`}>
                  {row.unread > 99 ? '99+' : row.unread}
                </span>
              )}
            </span>
          )}
        </span>
      </button>
    );
  }

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={onBackToHistory} aria-label="返回会话历史">
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>{view.goal || (view.runId ? '当前会话' : '新会话')}</strong>
          <small className="nav-status-line">
            <i className={`state-dot is-${view.status}`} aria-hidden="true" />
            <span>{RUN_STATUS_TEXT[view.status]}</span>
            {Object.keys(view.members).length > 0 && <span> · {Object.keys(view.members).length} 位成员</span>}
          </small>
        </div>
        <div className="nav-actions">
          <button type="button" className="nav-icon-btn has-badge" onClick={onOpenArtifacts} aria-label="查看工作区文件">
            <Icon name="folder" />
            {touchedFiles.length > 0 && <span className="icon-count">{touchedFiles.length}</span>}
          </button>
          <button type="button" className="nav-icon-btn" onClick={onOpenSettings} aria-label="打开设置中心">
            <Icon name="settings" />
          </button>
          {activeRun && !confirmStop && (
            <button
              type="button"
              className="nav-stop-btn"
              disabled={!canControl || stopping}
              onClick={() => setConfirmStop(true)}
              aria-label="停止运行"
            >
              <Icon name="stop" className="ico-xs" />
            </button>
          )}
        </div>
      </header>

      {connectionStatus !== 'connected' && (
        <div className="offline-strip" role="status">
          <span>{connectionStatus === 'reconnecting' ? '离线 · 重连中…' : '离线 · 正在恢复会话'}</span>
          {onRetryConnect && (
            <button type="button" onClick={onRetryConnect}>重试</button>
          )}
        </div>
      )}

      {confirmStop && activeRun && (
        <div className="confirm-strip" role="alert">
          <span>确认停止当前运行中的会话？</span>
          <div className="confirm-strip-actions">
            <button type="button" className="btn-danger-sm" disabled={stopping} onClick={() => void handleConfirmStop()}>
              {stopping ? '停止中…' : '停止'}
            </button>
            <button type="button" className="btn-ghost-sm" onClick={() => setConfirmStop(false)}>
              取消
            </button>
          </div>
        </div>
      )}

      {question ? (
        <button
          type="button"
          className="ask-strip"
          onClick={() => onSelectRoom(askerRoom ?? 'dm')}
        >
          <span className="ask-strip-badge">需你拍板</span>
          <span className="ask-strip-text">
            <strong>{actorLabel(view, question.actorId ?? rId)}</strong>：{question.text}
          </span>
          <Icon name="right" className="ico-xs" />
        </button>
      ) : memberRows.length > 0 && (
        <div className="hud-pulse-strip" role="status">
          <span className={`hud-pulse-dot ${workingCount > 0 ? 'is-working' : view.status === 'completed' ? 'is-done' : ''}`} />
          <span className="hud-pulse-summary">
            {workingCount > 0
              ? `${workingCount} 人并行工作中`
              : view.status === 'completed'
                ? '本轮已交付完成'
                : '团队休眠待命'}
            {waitingPeerCount > 0 ? ` · ${waitingPeerCount} 人等协同` : ''}
            {queuedCount > 0 ? ` · ${queuedCount} 人排队` : ''}
          </span>
          {touchedFiles.length > 0 && (
            <button type="button" className="hud-files-pill" onClick={onOpenArtifacts}>
              {touchedFiles.length} 个变更 →
            </button>
          )}
        </div>
      )}

      <SessionTelemetryBar view={view} variant="ribbon" />

      <div className="im-search-bar">
        <div className="im-search-box">
          <Icon name="search" className="ico-xs" />
          <input
            type="search"
            placeholder="搜索频道或成员"
            value={query}
            onChange={event => setQuery(event.target.value)}
            aria-label="搜索频道或成员"
          />
          {query && (
            <button type="button" className="input-clear" onClick={() => setQuery('')} aria-label="清空搜索">
              <Icon name="x" className="ico-xs" />
            </button>
          )}
        </div>
      </div>

      <div className="page-scroll im-list-scroll">
        {switchingSession ? (
          <div className="empty-card">
            <p>正在同步会话成员与消息…</p>
          </div>
        ) : (
          <>
            <div className="im-list-group">{channelRows.map(renderRow)}</div>

            {memberRows.length > 0 && (
              <>
                <div className="im-group-head">
                  <span>成员</span>
                  <small>{memberRows.length}</small>
                  {workingCount > 0 && <em className="im-live-pill">{workingCount} 工作中</em>}
                </div>
                <div className="im-list-group">{memberRows.map(renderRow)}</div>
              </>
            )}

            {filtered.length === 0 && (
              <div className="empty-card">
                <p>没有匹配的频道或成员</p>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
