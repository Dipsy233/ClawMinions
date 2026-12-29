import { useEffect, useMemo, useState } from 'react';
import type { RunView } from '@claw-view';
import { sameWorkspace, workspaceId, type WorkspaceRef } from '../lib/workspaceIdentity';
import { Icon } from './Icons';
import type { AppMode, RecentRunSummary, WorkspaceRunGroup } from '../types/bridge';

const PAGE_SIZE = 5;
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

export interface SessionRailProps {
  mode: AppMode;
  view: RunView;
  activeWorkspace: WorkspaceRef;
  activeSessionKey?: string;
  groups: WorkspaceRunGroup[];
  runningRunIds: string[];
  runningSessionKeys?: string[];
  tauriAvailable: boolean;
  overlay: boolean;
  onClose: () => void;
  onNewSessionInWorkspace: (workspace: WorkspaceRef) => void;
  onSelectSession: (workspace: WorkspaceRef, runIdOrDir: string, runId?: string, sessionKey?: string) => void;
  onDeleteSession: (workspace: WorkspaceRef, runId: string, directory?: string, sessionKey?: string) => void;
  onExportSession?: (workspace: WorkspaceRef, runId: string, directory?: string, sessionKey?: string) => void;
  onImportSession?: () => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (workspace: WorkspaceRef) => void;
  onRefreshGroups: () => void;
  onLoadMore: (targets: WorkspaceRunGroup[]) => Promise<boolean>;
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

function SessionDot({ status }: { status: string }) {
  const tone = status === 'completed' || status === 'demo' ? 'done' : status === 'stopped' ? 'idle' : status;
  return <span className={`member-dot tone-${tone}`} role="img" aria-label={STATUS_LABELS[status] ?? status} />;
}

export function SessionRail({
  mode, view, activeWorkspace, activeSessionKey, groups, runningRunIds, runningSessionKeys = [], tauriAvailable, overlay, onClose,
  onNewSessionInWorkspace, onSelectSession, onDeleteSession, onExportSession, onImportSession,
  onAddWorkspace, onRemoveWorkspace, onRefreshGroups, onLoadMore,
}: SessionRailProps) {
  const [limits, setLimits] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [pinnedMap, setPinnedMap] = useState<Record<string, true>>(() => loadPinnedSessions());
  const demo = mode === 'demo';
  const canManage = !demo && tauriAvailable;
  const runningSet = new Set(runningRunIds);
  const runningSessionSet = new Set(runningSessionKeys);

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

  // Pinning changes a row's position, never the recency of its project.
  const visibleGroups = useMemo(() => {
    const source = demo ? [DEMO_GROUP] : groups;
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of source) {
      if (names.has(name)) duplicates.add(name);
      names.add(name);
    }
    return source.map((group) => {
      const current = demo || sameWorkspace(group, activeWorkspace);
      const showPending = current && !demo && view.status !== 'idle' && !group.runs.some((r) => r.runId === view.runId);
      let latest = showPending ? Infinity : 0;
      const rows = group.runs.map((run) => {
        const time = Date.parse(run.updatedAt) || 0;
        latest = Math.max(latest, time);
        const pinKey = run.sessionKey || `${workspaceId(group)}::${run.runId}`;
        return { run, pinKey, pinned: !!pinnedMap[pinKey], time };
      });
      rows.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time);
      return { group, rows, current, showPending, latest, showPath: duplicates.has(group.name) };
    }).sort((a, b) => b.latest - a.latest || a.group.workspace.localeCompare(b.group.workspace));
  }, [demo, groups, pinnedMap, activeWorkspace.workspace, activeWorkspace.workspaceKey, view.status, view.runId]);

  async function showMore(group: WorkspaceRunGroup, next: number, needsPage: boolean) {
    const id = workspaceId(group);
    if (needsPage) {
      setLoading((prev) => ({ ...prev, [id]: true }));
      try {
        if (!await onLoadMore([group])) return;
      } finally {
        setLoading((prev) => ({ ...prev, [id]: false }));
      }
    }
    setLimits((prev) => ({ ...prev, [id]: next }));
  }

  function select(workspace: WorkspaceRef, run: RecentRunSummary) {
    if (demo) onClose();
    else onSelectSession(workspace, run.directory || run.runId, run.runId, run.sessionKey);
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
        {overlay && <button type="button" autoFocus className="sr-action" onClick={onClose} title="关闭历史会话" aria-label="关闭历史会话">
          <Icon name="x" />
        </button>}
      </div>
      <div className="sr-body">
        {!visibleGroups.length && (
          <div role="status" className="rail-empty">
            {canManage ? '点击上方文件夹图标添加工作区' : '暂无历史会话'}
          </div>
        )}
        {visibleGroups.map(({ group, rows, current, showPending, showPath }) => {
          const { name, workspace, hasMore = false, historyError } = group;
          const id = workspaceId(group);
          const isClosed = !!collapsed[id];
          const count = rows.length + Number(showPending);
          const limit = Math.min(limits[id] ?? PAGE_SIZE, rows.length);
          const entries = rows.map(({ run, ...row }) => {
            const active = demo || (current && (activeSessionKey && run.sessionKey
              ? activeSessionKey === run.sessionKey : view.runId === run.runId));
            const background = !active && ((!!run.sessionKey && runningSessionSet.has(run.sessionKey))
              || (current && runningSet.has(run.runId)));
            return { ...row, run, active, background };
          });
          // Keep the initial five and protected rows. Each click reveals five more ordinary rows.
          let ordinary = 0;
          const visible = entries.filter(({ pinned, active, background }, i) =>
            i < PAGE_SIZE || pinned || active || background || ++ordinary <= limit - PAGE_SIZE);
          const more = visible.length < rows.length || hasMore;
          const less = limit > PAGE_SIZE && ordinary > 0;
          const needsPage = !!historyError || (hasMore && visible.length + PAGE_SIZE > rows.length);
          const nextLimit = more ? limit + PAGE_SIZE : Math.max(limit, PAGE_SIZE);
          return (
            <div className="ws-group" key={id}>
              <div className={`ws-group-head ${current ? 'current' : ''}`}>
                <button
                  type="button"
                  className="ws-group-toggle"
                  aria-expanded={!isClosed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [id]: !prev[id] }))}
                  title={workspace}
                >
                  <Icon name="right" className="ico-xs ws-chevron" />
                  <Icon name="folder" />
                  <span className="ws-group-name">{name}</span>
                  <span className="ws-group-count">{count}{hasMore && '+'}</span>
                </button>
                {canManage && (
                  <button
                    type="button"
                    className="sr-action"
                    onClick={() => onNewSessionInWorkspace(group)}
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
                    onClick={() => onRemoveWorkspace(group)}
                    title="从列表移除此目录（不删除本地文件）"
                    aria-label={`从列表移除 ${name}`}
                  >
                    <Icon name="x" />
                  </button>
                )}
              </div>
              {!isClosed && (
                <>
                  {showPath && <div className="ws-group-path" title={workspace}><bdi dir="ltr">{workspace}</bdi></div>}
                  {count === 0 && !historyError && <div className="ws-empty">暂无历史会话</div>}
                  {showPending && (
                    <div className="ws-run-row on">
                      <button type="button" className="ws-run" aria-current="page" onClick={onClose}>
                        <span className="ws-run-top">
                          <SessionDot status={view.status} />
                          <span className="ws-run-title">{view.goal || '当前会话'}</span>
                        </span>
                      </button>
                    </div>
                  )}
                  {visible.map(({ run: r, pinKey, pinned, active, background }) => {
                    const key = pinKey;
                    const status = background ? 'running' : active && !demo ? view.status : r.status;
                    const title = (r.goal || r.runId).replace(/\s+/g, ' ');
                    const confirming = confirmDeleteKey === key;
                    const meta = [
                      background ? '后台运行中' : STATUS_LABELS[status],
                      formatRelativeDate(r.updatedAt),
                      r.minions && `${r.minions} 成员`,
                    ].filter(Boolean).join(' · ');
                    return (
                      <div key={key} className={`ws-run-row ${active ? 'on' : ''} ${pinned ? 'is-pinned' : ''} ${confirming ? 'is-confirming' : ''}`}>
                        <button
                          type="button"
                          className="ws-run"
                          aria-current={active ? 'page' : undefined}
                          title={[title, meta].filter(Boolean).join(" · ")}
                          onClick={() => select(group, r)}
                        >
                          <span className="ws-run-top">
                            <SessionDot status={status} />
                            {pinned && <Icon name="star" className="ico-xs ws-pin-mark" />}
                            <span className="ws-run-title">{title}</span>
                            {background ? <span className="ws-bg-badge">后台运行</span>
                              : r.updatedAt && <time className="ws-run-meta" dateTime={r.updatedAt}>{formatRelativeDate(r.updatedAt)}</time>}
                          </span>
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
                                  onExportSession(group, r.runId, r.directory, r.sessionKey);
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
                                onDeleteSession(group, r.runId, r.directory, r.sessionKey);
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
                  {(more || less || historyError) && (
                    <div className="ws-pages">
                      {(more || historyError) && <button type="button" disabled={loading[id]}
                        onClick={() => void showMore(group, nextLimit, needsPage)}>
                        <Icon name={historyError ? 'refresh' : 'down'} className="ico-xs" />
                        {loading[id] ? '加载中…' : historyError ? '加载失败，重试' : '显示更多'}
                      </button>}
                      {less && <button type="button" disabled={loading[id]}
                        onClick={() => setLimits((prev) => ({ ...prev, [id]: PAGE_SIZE }))}>
                        <Icon name="up" className="ico-xs" />收起
                      </button>}
                    </div>
                  )}
                </>
              )}
            </div>
          );
        })}
      </div>
      {canManage && (
        <button type="button" className="sr-new-btn" title="新建会话 (Ctrl+N · /new)" onClick={() => onNewSessionInWorkspace(activeWorkspace)}>
          <Icon name="plus" />新建会话
        </button>
      )}
    </aside>
  );
}
