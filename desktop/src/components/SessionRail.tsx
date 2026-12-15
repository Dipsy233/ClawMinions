import React, { useState } from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { Icon } from './Icons';
import { fmtTokens } from '../lib/format';
import type { AppMode, WorkspaceRunGroup } from '../types/bridge';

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
  groups: WorkspaceRunGroup[];
  runningRunIds: string[];
  tauriAvailable: boolean;
  onNewSessionInWorkspace: (workspace: string) => void;
  onSelectSession: (workspace: string, runIdOrDir: string, runId?: string) => void;
  onDeleteSession: (workspace: string, runId: string, directory?: string) => void;
  onAddWorkspace: () => void;
  onRemoveWorkspace: (workspace: string) => void;
  onRefreshGroups: () => void;
}

export function SessionRail({
  mode,
  view,
  activeWorkspace,
  groups,
  runningRunIds,
  tauriAvailable,
  onNewSessionInWorkspace,
  onSelectSession,
  onDeleteSession,
  onAddWorkspace,
  onRemoveWorkspace,
  onRefreshGroups,
}: SessionRailProps) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const runningSet = new Set(runningRunIds);

  const toggleGroup = (ws: string) => {
    setCollapsed((prev) => ({ ...prev, [ws]: !prev[ws] }));
  };

  const requestDelete = (key: string, ws: string, runId: string, directory?: string) => {
    if (confirmDeleteKey === key) {
      setConfirmDeleteKey(null);
      onDeleteSession(ws, runId, directory);
      return;
    }
    setConfirmDeleteKey(key);
    window.setTimeout(() => {
      setConfirmDeleteKey((cur) => (cur === key ? null : cur));
    }, 3500);
  };

  if (mode === 'demo') {
    return (
      <aside className="session-rail">
        <div className="sr-head">
          <button
            type="button"
            className="sr-new-btn"
            disabled
            title="演示模式下仅展示示例会话"
          >
            <Icon name="plus" />
            <span>新建会话</span>
          </button>
        </div>
        <div className="sr-body">
          <div className="ws-group">
            <div className="ws-group-head current">
              <div className="ws-group-toggle">
                <Icon name="down" className="ico dd-chev" />
                <Icon name="folder" className="ico y" />
                <span className="ws-group-name">ridgeline</span>
                <span className="ws-group-count">1</span>
              </div>
            </div>
            <div className="ws-group-path">~/projects/ridgeline</div>
            <div className="ws-run-list">
              <button type="button" className="ws-run on">
                <div className="ws-run-top">
                  <span className="ws-dot waiting" />
                  <span className="ws-run-title">官网暗色模式与移动导航</span>
                </div>
                <div className="ws-run-meta">
                  <span>演示中</span>
                  <span>· 4 成员</span>
                </div>
              </button>
            </div>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="session-rail">
      <div className="sr-head">
        <button
          type="button"
          className="sr-new-btn"
          disabled={!tauriAvailable}
          onClick={() => onNewSessionInWorkspace(activeWorkspace)}
          title="在当前工作区开启新会话"
        >
          <Icon name="plus" />
          <span>新建会话</span>
        </button>
        <button
          type="button"
          className="sr-add-ws"
          disabled={!tauriAvailable}
          onClick={onAddWorkspace}
          title="添加项目目录到工作区列表"
        >
          <Icon name="folder" />
        </button>
        <button
          type="button"
          className="sr-add-ws"
          disabled={!tauriAvailable}
          onClick={onRefreshGroups}
          title="刷新全部目录会话列表"
        >
          <Icon name="refresh" />
        </button>
      </div>

      <div className="sr-body">
        {groups.length === 0 ? (
          <div className="ws-empty">暂无工作区目录，点击上方文件夹图标添加</div>
        ) : (
          groups.map((g) => {
            const isCurrentWs = samePath(g.workspace, activeWorkspace);
            const isClosed = Boolean(collapsed[g.workspace]);
            const hasLiveUnsaved =
              isCurrentWs &&
              view.status !== 'idle' &&
              (!view.runId || !g.runs.some((r) => r.runId === view.runId));

            return (
              <div className="ws-group" key={g.workspace}>
                <div className={`ws-group-head ${isCurrentWs ? 'current' : ''}`}>
                  <button
                    type="button"
                    className="ws-group-toggle"
                    onClick={() => toggleGroup(g.workspace)}
                    title={g.workspace}
                  >
                    <Icon name={isClosed ? 'down' : 'up'} className="ico dd-chev" />
                    <Icon name="folder" className={`ico ${isCurrentWs ? 'y' : 'd'}`} />
                    <span className="ws-group-name">{g.name}</span>
                    <span className="ws-group-count">
                      {g.runs.length + (hasLiveUnsaved ? 1 : 0)}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="ws-group-act"
                    onClick={() => onNewSessionInWorkspace(g.workspace)}
                    title={`在 ${g.name} 中新建会话`}
                  >
                    <Icon name="plus" />
                  </button>
                  {!isCurrentWs && (
                    <button
                      type="button"
                      className="ws-group-act"
                      onClick={() => onRemoveWorkspace(g.workspace)}
                      title="从左侧列表移除此目录（不删除本地文件）"
                    >
                      <Icon name="x" />
                    </button>
                  )}
                </div>

                <div className="ws-group-path" title={g.workspace}>
                  {g.workspace}
                </div>

                {!isClosed && (
                  <div className="ws-run-list">
                    {hasLiveUnsaved && (
                      <button type="button" className="ws-run on">
                        <div className="ws-run-top">
                          <span className={`ws-dot ${view.status}`} />
                          <span className="ws-run-title">
                            {view.goal ? view.goal.replace(/\s+/g, ' ') : '当前进行中会话'}
                          </span>
                        </div>
                        <div className="ws-run-meta">
                          <span>进行中</span>
                          {view.order.length > 0 && <span>· {view.order.length} 成员</span>}
                        </div>
                      </button>
                    )}

                    {g.runs.length === 0 && !hasLiveUnsaved ? (
                      <div className="ws-empty">暂无历史会话</div>
                    ) : (
                      g.runs.map((r) => {
                        const rowKey = `${g.workspace}::${r.runId}`;
                        const isActiveRun = isCurrentWs && Boolean(view.runId && view.runId === r.runId);
                        const isRunningBg = isCurrentWs && runningSet.has(r.runId);
                        const dotStatus = isRunningBg ? 'running' : r.status;
                        const title = (r.goal || r.runId).replace(/\s+/g, ' ');
                        const rel = formatRelativeDate(r.updatedAt);
                        const isConfirming = confirmDeleteKey === rowKey;
                        return (
                          <div
                            key={rowKey}
                            className={`ws-run-row ${isActiveRun ? 'on' : ''}`}
                          >
                            <button
                              type="button"
                              className={`ws-run ${isActiveRun ? 'on' : ''}`}
                              onClick={() => onSelectSession(g.workspace, r.directory || r.runId, r.runId)}
                              title={title}
                            >
                              <div className="ws-run-top">
                                <span className={`ws-dot ${dotStatus}`} />
                                <span className="ws-run-title">{title}</span>
                              </div>
                              <div className="ws-run-meta">
                                {isRunningBg ? (
                                  <span className="y">后台运行中</span>
                                ) : (
                                  rel && <span>{rel}</span>
                                )}
                                {r.minions ? <span>· {r.minions} 人</span> : null}
                                {r.totalTokens ? <span>· {fmtTokens(r.totalTokens)} tok</span> : null}
                              </div>
                            </button>
                            <button
                              type="button"
                              className={`ws-run-del ${isConfirming ? 'confirm' : ''}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                requestDelete(rowKey, g.workspace, r.runId, r.directory);
                              }}
                              title={isConfirming ? '再次点击确认删除此会话' : '删除此会话'}
                              aria-label={isConfirming ? '确认删除此会话' : '删除此会话'}
                            >
                              {isConfirming ? <span>确认删除</span> : <Icon name="trash" className="ico-xs" />}
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
