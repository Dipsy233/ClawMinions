import { SwipeRow } from '@claw-web/components/SwipeRow';
import { useEffect, useState } from 'react';
import type { RunView } from '@claw-view';
import brandShipUrl from '../assets/brand-ship.png?no-inline';
import type { ConnectionStatus, LanWorkspaceSummary, RecentRun } from '../types/lan';
import { Icon } from '@claw-web/components/Icons';

export interface HistoryScreenProps {
  projectName: string;
  activeSessionKey?: string;
  activeWorkspaceKey?: string;
  activeWorkspaceName?: string;
  workspaces?: LanWorkspaceSummary[];
  status: ConnectionStatus;
  canControl: boolean;
  loadingRuns: boolean;
  runsError?: string | null;
  switchingSession: boolean;
  error?: string | null;
  view: RunView;
  recentRuns: RecentRun[];
  runningRunIds?: string[];
  runningSessionKeys?: string[];
  onRefresh: () => Promise<void>;
  onOpenCurrent: () => void;
  onSelectRun: (sessionKeyOrRunId: string) => Promise<void>;
  onDeleteRun: (sessionKeyOrRunId: string) => Promise<void>;
  onCreateRun: (goal?: string, workspaceKey?: string) => Promise<void>;
  onOpenConnection: () => void;
  onOpenSettings: () => void;
  onSwitchPc: () => void;
}
const PINNED_RUNS_KEY = 'clawminions.mobile.pinnedRuns.v1';

export function loadPinnedSessionIds(storage?: Pick<Storage, 'getItem'>): string[] {
  try {
    const target = storage ?? globalThis.localStorage;
    const raw = target?.getItem(PINNED_RUNS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : [];
  } catch {
    return [];
  }
}

export function savePinnedSessionIds(ids: string[], storage?: Pick<Storage, 'setItem'>): void {
  try {
    const target = storage ?? globalThis.localStorage;
    target?.setItem(PINNED_RUNS_KEY, JSON.stringify([...new Set(ids)]));
  } catch {
    /* ignore storage quota */
  }
}

const RUN_STATUS_LABELS: Record<string, string> = {
  idle: '待命',
  running: '执行中',
  waiting: '等待回复',
  completed: '已结束',
  stopped: '已停止',
  failed: '已失败',
};

function formatRunTime(value: string): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  }
  return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
}

export function HistoryScreen({
  projectName,
  activeSessionKey = '',
  activeWorkspaceKey = '',
  activeWorkspaceName = '',
  workspaces = [],
  status,
  canControl,
  loadingRuns,
  runsError,
  switchingSession,
  error,
  view,
  recentRuns,
  runningRunIds = [],
  runningSessionKeys = [],
  onRefresh,
  onOpenCurrent,
  onSelectRun,
  onDeleteRun,
  onCreateRun,
  onOpenConnection,
  onOpenSettings,
  onSwitchPc,
}: HistoryScreenProps) {
  const [composerOpen, setComposerOpen] = useState(false);
  const [goalDraft, setGoalDraft] = useState('');
  const [selectedWorkspaceKey, setSelectedWorkspaceKey] = useState<string>('all');
  const [createWorkspaceKey, setCreateWorkspaceKey] = useState<string>('');
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [localError, setLocalError] = useState('');
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => loadPinnedSessionIds());

  function togglePinSession(sessionId: string, runId: string) {
    setPinnedIds(prev => {
      const isPinned = prev.includes(sessionId) || prev.includes(runId);
      const next = isPinned
        ? prev.filter(id => id !== sessionId && id !== runId)
        : [sessionId, ...prev];
      savePinnedSessionIds(next);
      return next;
    });
  }

  const isRunPinned = (run: RecentRun) => {
    const sessionId = run.sessionKey || run.runId;
    return pinnedIds.includes(sessionId) || pinnedIds.includes(run.runId);
  };

  const multiWorkspace = workspaces.length > 1;
  const effectiveFilter = multiWorkspace && selectedWorkspaceKey !== 'all'
    && workspaces.some(ws => ws.workspaceKey === selectedWorkspaceKey)
    ? selectedWorkspaceKey
    : 'all';

  const defaultCreateWsKey = (
    (effectiveFilter !== 'all' ? effectiveFilter : '')
    || (activeWorkspaceKey && workspaces.some(ws => ws.workspaceKey === activeWorkspaceKey) ? activeWorkspaceKey : '')
    || workspaces.find(ws => ws.active)?.workspaceKey
    || workspaces[0]?.workspaceKey
    || ''
  );

  useEffect(() => {
    if (!composerOpen) return;
    setCreateWorkspaceKey(prev => (prev && workspaces.some(ws => ws.workspaceKey === prev) ? prev : defaultCreateWsKey));
  }, [composerOpen, defaultCreateWsKey, workspaces]);

  const busy = creating || switchingSession || openingId !== null || deletingId !== null;
  const currentRunId = view.runId || '';
  const currentSessionId = activeSessionKey || currentRunId;

  const isRunActive = (run: RecentRun) => {
    if (activeSessionKey && run.sessionKey) return run.sessionKey === activeSessionKey;
    return Boolean(currentRunId && run.runId === currentRunId);
  };

  const isRunBgRunning = (run: RecentRun) => {
    if (run.sessionKey && runningSessionKeys.length > 0) {
      return runningSessionKeys.includes(run.sessionKey);
    }
    return runningRunIds.includes(run.runId);
  };

  const filteredRuns = effectiveFilter === 'all'
    ? recentRuns
    : recentRuns.filter(run => run.workspaceKey === effectiveFilter);
  const unpinnedAndPinned = filteredRuns.filter(run => !isRunActive(run));
  const historyList = [
    ...unpinnedAndPinned.filter(run => isRunPinned(run)),
    ...unpinnedAndPinned.filter(run => !isRunPinned(run)),
  ];
  const totalRunningCount = runningSessionKeys.length > 0 ? runningSessionKeys.length : runningRunIds.length;
  const currentWorkspaceLabel = activeWorkspaceName
    || workspaces.find(ws => ws.workspaceKey === activeWorkspaceKey)?.name
    || '';

  async function handleSelect(sessionId: string) {
    if (!canControl || busy) return;
    setLocalError('');
    setConfirmDeleteId(null);
    setOpeningId(sessionId);
    try {
      await onSelectRun(sessionId);
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpeningId(null);
    }
  }

  async function handleDelete(sessionId: string) {
    if (!canControl || busy) return;
    setLocalError('');
    setDeletingId(sessionId);
    try {
      await onDeleteRun(sessionId);
      setConfirmDeleteId(null);
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setDeletingId(null);
    }
  }

  async function handleCreate(goalText?: string) {
    if (!canControl || busy) return;
    setLocalError('');
    setCreating(true);
    const targetWorkspaceKey = multiWorkspace
      ? (createWorkspaceKey || defaultCreateWsKey || undefined)
      : (activeWorkspaceKey || workspaces[0]?.workspaceKey || undefined);
    try {
      await onCreateRun(goalText, targetWorkspaceKey);
      setGoalDraft('');
      setComposerOpen(false);
    } catch (reason) {
      setLocalError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setCreating(false);
    }
  }

  const displayError = localError || error || '';

  return (
    <div className="page-shell">
      <header className="nav-bar history-nav">
        <div className="brand-pill">
          <span
            className="brand-ship-icon"
            style={{ WebkitMaskImage: `url("${brandShipUrl}")`, maskImage: `url("${brandShipUrl}")` }}
            aria-hidden="true"
          />
          <div className="brand-copy">
            <strong>{projectName || 'ClawMinions'}</strong>
            <small>
              {status === 'connected'
                ? totalRunningCount > 0
                  ? `${totalRunningCount} 个会话协作中`
                  : recentRuns.length > 0
                    ? multiWorkspace
                      ? `${workspaces.length} 个工作区 · ${recentRuns.length} 个会话`
                      : `${recentRuns.length} 个历史会话 · 待命`
                    : '工作区待命 · 新建或选择会话'
                : status === 'unauthorized'
                  ? '配对已失效 · 需重新配对'
                  : '离线 · 正在恢复连接…'}
            </small>
          </div>
        </div>
        <div className="nav-actions">
          {status !== 'connected' && (
            <button
              type="button"
              className={`conn-chip is-${status}`}
              onClick={onOpenConnection}
              aria-label="连接状态与配对管理"
            >
              <i className="conn-dot" aria-hidden="true" />
              <span>{status === 'unauthorized' ? '重新配对' : '离线重连'}</span>
            </button>
          )}
          <button
            type="button"
            className="nav-icon-btn"
            disabled={status !== 'connected' || loadingRuns || busy}
            onClick={() => void onRefresh().catch(reason => setLocalError(reason instanceof Error ? reason.message : String(reason)))}
            aria-label="刷新会话历史"
          >
            <Icon name="refresh" className={`ico ${loadingRuns ? 'is-spin' : ''}`} />
          </button>
          <button
            type="button"
            className="nav-icon-btn"
            onClick={onOpenSettings}
            aria-label="打开设置中心"
          >
            <Icon name="settings" className="ico" />
          </button>
        </div>
      </header>

      <div className="page-scroll history-body">
        {displayError && (
          <p className="alert-banner" role="alert">
            {displayError}
          </p>
        )}

        {status !== 'connected' && (
          <div className="sync-banner" role="status">
            <span>
              {status === 'unauthorized'
                ? '配对授权已失效，请重新配对。'
                : status === 'reconnecting'
                  ? '离线 · 重连中，稍候自动恢复…'
                  : '离线 · 正在恢复工作台会话…'}
            </span>
            <button type="button" onClick={status === 'unauthorized' ? onSwitchPc : onOpenConnection}>
              {status === 'unauthorized' ? '重新配对' : '重试'}
            </button>
          </div>
        )}

        <div className="new-session-bar">
          {!composerOpen ? (
            <button
              type="button"
              className="btn-primary new-session-btn"
              disabled={!canControl || busy}
              onClick={() => setComposerOpen(true)}
            >
              <Icon name="plus" className="ico" />
              <span>新建会话</span>
            </button>
          ) : (
            <form
              className="new-session-panel"
              onSubmit={event => {
                event.preventDefault();
                void handleCreate(goalDraft.trim() || undefined);
              }}
            >
              <div className="new-session-panel-head">
                <strong>新建协作会话</strong>
                <button type="button" className="ghost-icon-btn" onClick={() => setComposerOpen(false)} aria-label="收起">
                  <Icon name="x" className="ico-xs" />
                </button>
              </div>
              {multiWorkspace && (
                <div className="workspace-picker" role="radiogroup" aria-label="选择目标工作区">
                  {workspaces.map(ws => {
                    const active = (createWorkspaceKey || defaultCreateWsKey) === ws.workspaceKey;
                    return (
                      <button
                        key={ws.workspaceKey}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={`workspace-pill ${active ? 'is-active' : ''}`}
                        disabled={creating}
                        onClick={() => setCreateWorkspaceKey(ws.workspaceKey)}
                      >
                        {ws.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <textarea
                rows={3}
                placeholder="输入这次想完成的任务（选填，留空则进入空白会话）"
                value={goalDraft}
                onChange={event => setGoalDraft(event.target.value)}
                disabled={creating}
                autoFocus
              />
              <div className="new-session-panel-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={creating || !canControl}
                  onClick={() => void handleCreate(undefined)}
                >
                  空白会话
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={creating || !canControl}
                >
                  {creating ? '创建中…' : goalDraft.trim() ? '创建并开始' : '创建进入'}
                </button>
              </div>
            </form>
          )}
        </div>

        {currentSessionId && (
          <section className="history-section">
            <div className="section-label">
              <span>当前打开会话</span>
              <em className={`status-tag is-${view.status}`}>
                {RUN_STATUS_LABELS[view.status] ?? '进行中'}
              </em>
            </div>
            <button
              type="button"
              className="session-card is-active"
              disabled={status !== 'connected' || busy}
              onClick={onOpenCurrent}
            >
              <span className={`session-dot is-${view.status}`} aria-hidden="true" />
              <span className="session-copy">
                <strong>{view.goal || '当前会话'}</strong>
                <small>
                  {multiWorkspace && currentWorkspaceLabel ? `${currentWorkspaceLabel} · ` : ''}
                  {Object.keys(view.members).length > 0
                    ? `${Object.keys(view.members).length} 位协作成员 · 点击进入成员列表`
                    : '点击进入成员列表'}
                </small>
              </span>
              <Icon name="right" className="ico-xs chevron" />
            </button>
          </section>
        )}

        <section className="history-section">
          <div className="section-label">
            <span>历史会话</span>
            <span className="section-count">{historyList.length}</span>
          </div>

          {multiWorkspace && (
            <div className="workspace-filter-bar" role="tablist" aria-label="按工作区筛选历史会话">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveFilter === 'all'}
                className={`workspace-pill ${effectiveFilter === 'all' ? 'is-active' : ''}`}
                onClick={() => setSelectedWorkspaceKey('all')}
              >
                全部
              </button>
              {workspaces.map(ws => (
                <button
                  key={ws.workspaceKey}
                  type="button"
                  role="tab"
                  aria-selected={effectiveFilter === ws.workspaceKey}
                  className={`workspace-pill ${effectiveFilter === ws.workspaceKey ? 'is-active' : ''}`}
                  onClick={() => setSelectedWorkspaceKey(ws.workspaceKey)}
                >
                  <span>{ws.name}</span>
                  {typeof ws.runningCount === 'number' && ws.runningCount > 0 && (
                    <i className="workspace-pill-dot" aria-hidden="true" />
                  )}
                </button>
              ))}
            </div>
          )}

          {runsError && status === 'connected' && (
            <div className="runs-error-strip" role="alert">
              <span>加载历史失败：{runsError}</span>
              <button
                type="button"
                disabled={loadingRuns || busy}
                onClick={() => {
                  setLocalError('');
                  void onRefresh().catch(reason => setLocalError(reason instanceof Error ? reason.message : String(reason)));
                }}
              >
                {loadingRuns ? '重试中…' : '重试'}
              </button>
            </div>
          )}

          {loadingRuns && historyList.length === 0 ? (
            <div className="empty-card">
              <p>正在加载历史会话…</p>
            </div>
          ) : historyList.length === 0 ? (
            <div className="empty-card">
              <Icon name="history" className="empty-ico" />
              <strong>{currentSessionId ? '没有更多历史会话' : '还没有历史会话'}</strong>
              <p>点击上方「新建会话」即可在手机端遥控电脑开始协作。</p>
            </div>
          ) : (
            <div className="list-group">
              {historyList.map(run => {
                const sessionId = run.sessionKey || run.runId;
                const isOpening = openingId === sessionId;
                const isDeleting = deletingId === sessionId;
                const isConfirmDel = confirmDeleteId === sessionId;
                const isBgRunning = isRunBgRunning(run);
                const effStatus = isBgRunning ? 'running' : (run.status || 'idle');
                const label = isBgRunning ? '后台运行中' : (RUN_STATUS_LABELS[run.status] ?? '历史会话');
                const time = formatRunTime(run.updatedAt);
                const wsTag = multiWorkspace && run.workspaceName ? run.workspaceName : '';
                const pinned = isRunPinned(run);
                return (
                  <SwipeRow key={sessionId} actions={<>
                    <button className="btn-ghost-sm" disabled={busy} onClick={() => togglePinSession(sessionId, run.runId)}>{pinned ? '取消置顶' : '置顶'}</button>
                    <button className="btn-danger-sm" disabled={!canControl || busy} onClick={() => setConfirmDeleteId(sessionId)}>删除</button>
                  </>}>
                  <div className={`session-row-wrap ${isOpening ? 'is-loading' : ''} ${pinned ? 'is-pinned' : ''}`}>
                    <button
                      type="button"
                      className="session-card-main"
                      disabled={!canControl || busy}
                      onClick={() => void handleSelect(sessionId)}
                    >
                      <span className={`session-dot is-${effStatus}`} aria-hidden="true" />
                      <span className="session-copy">
                        <strong>
                          {pinned && <span className="session-pin-badge">置顶</span>}
                          {run.goal || run.runId}
                        </strong>
                        <small className="session-meta-line">
                          {wsTag && <span className="session-ws-tag">{wsTag}</span>}
                          <span>
                            {isOpening
                              ? '正在切换并加载记录…'
                              : isDeleting
                                ? '正在删除…'
                                : `${label}${time ? ` · ${time}` : ''}`}
                          </span>
                        </small>
                      </span>
                    </button>
                    <div className="session-row-actions">
                      {isConfirmDel ? (
                        <>
                          <button
                            type="button"
                            className="btn-danger-sm"
                            disabled={!canControl || busy}
                            onClick={() => void handleDelete(sessionId)}
                          >
                            {isDeleting ? '删中…' : '确认'}
                          </button>
                          <button
                            type="button"
                            className="btn-ghost-sm"
                            disabled={busy}
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={`session-pin-btn ${pinned ? 'is-on' : ''}`}
                            disabled={busy}
                            onClick={() => togglePinSession(sessionId, run.runId)}
                            aria-label={`${pinned ? '取消置顶' : '置顶会话'} ${run.goal || run.runId}`}
                            title={pinned ? '取消置顶' : '置顶会话'}
                          >
                            <Icon name="pin" className="ico-xs" />
                          </button>
                          <button
                            type="button"
                            className="session-del-btn"
                            disabled={!canControl || busy}
                            onClick={() => setConfirmDeleteId(sessionId)}
                            aria-label={`删除会话 ${run.goal || run.runId}`}
                          >
                            <Icon name="trash" className="ico-xs" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                  </SwipeRow>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
