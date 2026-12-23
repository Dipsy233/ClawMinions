import { useEffect, useState } from 'react';
import type { RunView } from '@claw-view';
import { Icon } from './Icons';
import { RailSearch } from './LeftRail';
import { fmtTokens } from '../lib/format';
import type { AppMode, RecentRunSummary, WorkspaceRunGroup } from '../types/bridge';

const PINNED_SESSIONS_STORAGE_KEY = 'clawminions.desktop.pinnedSessions.v1';

function loadPinnedSessions(): Record<string, true> {
  try {
    if (typeof window === 'undefined') return {};
    const raw = window.localStorage.getItem(PINNED_SESSIONS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      const out: Record<string, true> = {};
      for (const item of parsed) {
        if (typeof item === 'string' && item) out[item] = true;
      }
      return out;
    }
    if (parsed && typeof parsed === 'object') {
      const out: Record<string, true> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (v && k) out[k] = true;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

function savePinnedSessions(pinned: Record<string, true>): void {
  try {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(PINNED_SESSIONS_STORAGE_KEY, JSON.stringify(Object.keys(pinned)));
  } catch {
    /* ignore restricted webview storage */
  }
}

function buildPinKey(workspace: string, run: Pick<RecentRunSummary, 'runId' | 'sessionKey'>): string {
  if (run.sessionKey) return run.sessionKey;
  const normWs = workspace.replace(/[\\/]+$/, '').toLowerCase();
  return `${normWs}::${run.runId}`;
}

function formatRelativeDate(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  if (diffSec < 86400 * 7) return `${Math.floor(diffSec / 86400)} 天前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

function samePath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/, '').toLowerCase() === b.replace(/[\\/]+$/, '').toLowerCase();
}

export interface SessionRailProps {
  mode: AppMode;
  view: RunView;
  activeWorkspace: string;
  activeSessionKey?: string;
  groups: WorkspaceRunGroup[];
  runningRunIds: string[];
  runningSessionKeys?: string[];
  tauriAvailable: boolean;
  onClose: () => void;
  onNewSessionInWorkspace: (workspace: string) => void;
  onSelectSession: (workspace: string, runIdOrDir: string, runId?: string, sessionKey?: string) => void;
  onDeleteSession: (workspace: string, runId: string, directory?: string, sessionKey?: string) => void;
  onExportSession?: (workspace: string, runId: string, directory?: string, sessionKey?: string) => void;
  onImportSession?: () => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (workspace: string) => void;
  onRefreshGroups: () => void;
}

const DEMO_GROUP: WorkspaceRunGroup = {
  workspace: '~/projects/ridgeline',
  name: 'ridgeline',
  runs: [{ runId: 'demo', goal: '官网暗色模式与移动导航', status: 'demo', updatedAt: '', directory: '' }],
};

const STATUS_LABELS: Record<string, string> = {
  demo: '演示中',
  idle: '待命',
  running: '执行中',
  waiting: '等待中',
  completed: '本轮已结束',
  failed: '执行失败',
  stopped: '已停止',
};

export function SessionRail({
  mode, view, activeWorkspace, activeSessionKey, groups, runningRunIds, runningSessionKeys = [], tauriAvailable, onClose,
  onNewSessionInWorkspace, onSelectSession, onDeleteSession, onExportSession, onImportSession,
  onAddWorkspace, onRemoveWorkspace, onRefreshGroups,
}: SessionRailProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [pinnedMap, setPinnedMap] = useState<Record<string, true>>(() => loadPinnedSessions());
  const [query, setQuery] = useState('');
  const demo = mode === 'demo';
  const canManage = !demo && tauriAvailable;
  const currentStatus = view.status === 'waiting' && view.question ? '待回复' : STATUS_LABELS[view.status];
  const runningSet = new Set(runningRunIds);
  const runningSessionSet = new Set(runningSessionKeys);
  const needle = query.trim().toLowerCase();

  useEffect(() => {
    if (!confirmDeleteKey) return;
    const timer = window.setTimeout(() => setConfirmDeleteKey(null), 4000);
    return () => window.clearTimeout(timer);
  }, [confirmDeleteKey]);

  const togglePin = (pinKey: string) => {
    setPinnedMap((prev) => {
      const next = { ...prev };
      if (next[pinKey]) {
        delete next[pinKey];
      } else {
        next[pinKey] = true;
      }
      savePinnedSessions(next);
      return next;
    });
  };

  // Include a just-started run even before the first persisted summary arrives.
  const visibleGroups = (demo ? [DEMO_GROUP] : groups).flatMap((group) => {
    const current = demo || samePath(group.workspace, activeWorkspace);
    const pending = current && !demo && view.status !== 'idle' && !group.runs.some((r) => r.runId === view.runId);
    const workspaceMatch = !needle || group.name.toLowerCase().includes(needle) || group.workspace.toLowerCase().includes(needle);
    const filteredRuns = workspaceMatch ? group.runs : group.runs.filter((r) =>
      r.goal.toLowerCase().includes(needle) || r.runId.toLowerCase().includes(needle));
    // Stable sort: pinned sessions float to the top of this workspace while preserving chronological order within each bucket.
    const sortedRuns = [...filteredRuns].sort((a, b) => {
      const aPinned = Boolean(pinnedMap[buildPinKey(group.workspace, a)]);
      const bPinned = Boolean(pinnedMap[buildPinKey(group.workspace, b)]);
      if (aPinned === bPinned) return 0;
      return aPinned ? -1 : 1;
    });
    const showPending = pending && (workspaceMatch || view.goal.toLowerCase().includes(needle));
    if (!workspaceMatch && !sortedRuns.length && !showPending) return [];
    return [{ ...group, current, runs: sortedRuns, showPending }];
  });

  function select(workspace: string, run: RecentRunSummary) {
    if (demo) onClose();
    else onSelectSession(workspace, run.directory || run.runId, run.runId, run.sessionKey);
  }

  function openFirst() {
    for (const group of visibleGroups) {
      if (collapsed[group.workspace]) continue;
      if (group.showPending) return onClose();
      if (group.runs[0]) return select(group.workspace, group.runs[0]);
    }
  }

  return (
    <aside className="session-rail" aria-label="历史会话">
      <div className="sr-head">
        <strong>历史会话</strong>
        {canManage && (
          <>
            {onImportSession && (
              <button type="button" className="sr-action" onClick={onImportSession} title="导入会话 (.clawrun.json)" aria-label="导入会话">
                <Icon name="upload" />
              </button>
            )}
            <button type="button" className="sr-action" onClick={onAddWorkspace} title="添加工作区" aria-label="添加工作区">
              <Icon name="folder" />
            </button>
            <button type="button" className="sr-action" onClick={onRefreshGroups} title="刷新全部会话" aria-label="刷新全部会话">
              <Icon name="refresh" />
            </button>
          </>
        )}
        <button type="button" className="sr-action" onClick={onClose} title="关闭历史会话" aria-label="关闭历史会话">
          <Icon name="x" />
        </button>
      </div>
      <div className="sr-search">
        <RailSearch
          label="搜索项目或历史会话"
          query={query}
          onChange={(value) => {
            setQuery(value);
            setConfirmDeleteKey(null);
            if (value.trim()) setCollapsed({});
          }}
          onEnter={openFirst}
        />
      </div>
      <div className="sr-body">
        {!visibleGroups.length && (
          <div role="status" className="rail-empty">
            {needle ? '没有匹配的项目或会话' : canManage ? '点击上方文件夹图标添加工作区' : '暂无历史会话'}
          </div>
        )}
        {visibleGroups.map(({ name, workspace, runs, current, showPending }) => {
          const isClosed = !!collapsed[workspace];
          const count = runs.length + Number(showPending);
          return (
            <div className="ws-group" key={workspace}>
              <div className={`ws-group-head ${current ? 'current' : ''}`}>
                <button
                  type="button"
                  className="ws-group-toggle"
                  aria-expanded={!isClosed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [workspace]: !prev[workspace] }))}
                  title={workspace}
                >
                  <Icon name={isClosed ? 'right' : 'down'} className="ico-xs" />
                  <Icon name="folder" />
                  <span className="ws-group-name">{name}</span>
                  <span className="ws-group-count">{count}</span>
                </button>
                {canManage && (
                  <button
                    type="button"
                    className="sr-action"
                    onClick={() => onNewSessionInWorkspace(workspace)}
                    title={`在 ${name} 中新建会话`}
                    aria-label={`在 ${name} 中新建会话`}
                  >
                    <Icon name="plus" />
                  </button>
                )}
                {canManage && !current && (
                  <button
                    type="button"
                    className="sr-action"
                    onClick={() => onRemoveWorkspace(workspace)}
                    title="从列表移除此目录（不删除本地文件）"
                    aria-label={`从列表移除 ${name}`}
                  >
                    <Icon name="x" />
                  </button>
                )}
              </div>
              {!isClosed && (
                <>
                  <div className="ws-group-path" title={workspace}><bdi dir="ltr">{workspace}</bdi></div>
                  {count === 0 && <div className="ws-empty">暂无历史会话</div>}
                  {showPending && (
                    <div className="ws-run-row on">
                      <button type="button" className="ws-run" aria-current="page" onClick={onClose}>
                        <span className="ws-run-top">
                          <span className={`ws-dot ${view.status}`} />
                          <span className="ws-run-title">{view.goal || '当前会话'}</span>
                        </span>
                        <span className="ws-run-meta">{currentStatus} · {view.order.length} 成员</span>
                      </button>
                    </div>
                  )}
                  {runs.map((r) => {
                    const key = r.sessionKey || `${workspace}::${r.runId}`;
                    const pinKey = buildPinKey(workspace, r);
                    const pinned = Boolean(pinnedMap[pinKey]);
                    const active = demo || (
                      activeSessionKey && r.sessionKey
                        ? activeSessionKey === r.sessionKey
                        : current && view.runId === r.runId
                    );
                    const isRunningElsewhere = r.sessionKey
                      ? runningSessionSet.has(r.sessionKey) || (current && runningSet.has(r.runId))
                      : current && runningSet.has(r.runId);
                    const background = !active && isRunningElsewhere;
                    const status = background ? 'running' : active && !demo ? view.status : r.status;
                    const title = (r.goal || r.runId).replace(/\s+/g, ' ');
                    const confirming = confirmDeleteKey === key;
                    const meta = [
                      background ? '后台运行中' : active && !demo ? currentStatus : STATUS_LABELS[status],
                      formatRelativeDate(r.updatedAt),
                      r.minions && `${r.minions} 成员`,
                      r.totalTokens && `${fmtTokens(r.totalTokens)} tok`,
                    ].filter(Boolean).join(' · ');
                    return (
                      <div key={key} className={`ws-run-row ${active ? 'on' : ''} ${pinned ? 'is-pinned' : ''} ${confirming ? 'is-confirming' : ''}`}>
                        <button
                          type="button"
                          className="ws-run"
                          aria-current={active ? 'page' : undefined}
                          title={title}
                          onClick={() => select(workspace, r)}
                        >
                          <span className="ws-run-top">
                            <span className={`ws-dot ${status}`} />
                            {pinned && <Icon name="star" className="ico-xs ws-pin-mark" />}
                            <span className="ws-run-title">{title}</span>
                            {background && <span className="ws-bg-badge">后台运行中</span>}
                          </span>
                          <span className="ws-run-meta" title={meta}>{meta}</span>
                        </button>
                        {!confirming && (
                          <div className="ws-run-actions">
                            {!demo && (
                              <button
                                type="button"
                                className={`sr-action ws-run-pin ${pinned ? 'on' : ''}`}
                                aria-pressed={pinned}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePin(pinKey);
                                }}
                                title={pinned ? '取消置顶会话' : '置顶常用会话'}
                                aria-label={pinned ? '取消置顶此会话' : '置顶此会话'}
                              >
                                <Icon name="star" className="ico-xs" />
                              </button>
                            )}
                            {canManage && onExportSession && (
                              <button
                                type="button"
                                className="sr-action ws-run-del"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onExportSession(workspace, r.runId, r.directory, r.sessionKey);
                                }}
                                title="导出会话归档 (.clawrun.json)"
                                aria-label="导出此会话"
                              >
                                <Icon name="download" className="ico-xs" />
                              </button>
                            )}
                            {canManage && (
                              <button
                                type="button"
                                className="sr-action ws-run-del"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setConfirmDeleteKey(key);
                                }}
                                title="删除此会话"
                                aria-label="删除此会话"
                              >
                                <Icon name="trash" className="ico-xs" />
                              </button>
                            )}
                          </div>
                        )}
                        {canManage && confirming && (
                          <div className="ws-confirm-pill" role="group" aria-label="确认删除会话">
                            <button
                              type="button"
                              className="sr-action ws-run-del confirm"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteKey(null);
                                onDeleteSession(workspace, r.runId, r.directory, r.sessionKey);
                              }}
                              title="确认删除此会话"
                              aria-label="确认删除此会话"
                            >
                              确认删除
                            </button>
                            <button
                              type="button"
                              className="sr-action ws-confirm-cancel"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirmDeleteKey(null);
                              }}
                              title="取消删除"
                              aria-label="取消删除"
                            >
                              <Icon name="x" className="ico-xs" />
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          );
        })}
      </div>
      {canManage && (
        <button type="button" className="sr-new-btn" onClick={() => onNewSessionInWorkspace(activeWorkspace)}>
          <Icon name="plus" />新建会话
        </button>
      )}
    </aside>
  );
}
