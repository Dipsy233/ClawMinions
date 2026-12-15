import React, { useEffect, useState } from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';
import { Icon } from './Icons';
import { actorLabel } from '../lib/format';
import type { AppMode } from '../types/bridge';

export interface TopBarProps {
  mode: AppMode;
  projectName: string;
  workspacePath: string;
  view: RunView;
  demoStep: number;
  sessionsOpen: boolean;
  railOpen: boolean;
  panelOpen: boolean;
  hasFiles: boolean;
  tauriAvailable: boolean;
  bridgeConnected: boolean;
  bridgeError?: string | null;
  onToggleSessions: () => void;
  onToggleRail: () => void;
  onTogglePanel: () => void;
  onPickWorkspace: () => void;
  onNewSession: () => void;
  onOpenModels: () => void;
  onJumpToAsker?: () => void;
  onMaximizedChange?: (maximized: boolean) => void;
}

export function TopBar({
  mode,
  projectName,
  workspacePath,
  view,
  demoStep,
  sessionsOpen,
  railOpen,
  panelOpen,
  hasFiles,
  tauriAvailable,
  bridgeConnected,
  bridgeError,
  onToggleSessions,
  onToggleRail,
  onTogglePanel,
  onPickWorkspace,
  onNewSession,
  onOpenModels,
  onJumpToAsker,
  onMaximizedChange,
}: TopBarProps) {
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    if (!tauriAvailable) return;
    let unlisten: (() => void) | undefined;
    let active = true;

    void (async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        if (!active) return;
        const win = getCurrentWindow();

        const syncMax = async () => {
          try {
            const maxed = await win.isMaximized();
            if (active) {
              setIsMaximized(maxed);
              onMaximizedChange?.(maxed);
            }
          } catch {
            /* ignore outside native window */
          }
        };

        await syncMax();
        const fn = await win.onResized(() => {
          void syncMax();
        });
        if (active) unlisten = fn;
        else fn();
      } catch {
        /* ignore outside native window */
      }
    })();

    return () => {
      active = false;
      unlisten?.();
    };
  }, [tauriAvailable, onMaximizedChange]);

  const handleMinimize = () => {
    if (!tauriAvailable) return;
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().minimize())
      .catch(() => {});
  };

  const handleToggleMaximize = () => {
    if (!tauriAvailable) return;
    void import('@tauri-apps/api/window')
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        await win.toggleMaximize();
        const maxed = await win.isMaximized();
        setIsMaximized(maxed);
        onMaximizedChange?.(maxed);
      })
      .catch(() => {});
  };

  const handleClose = () => {
    if (!tauriAvailable) return;
    void import('@tauri-apps/api/window')
      .then(({ getCurrentWindow }) => getCurrentWindow().close())
      .catch(() => {});
  };

  const rId = rootId(view);
  const askerName = view.question ? actorLabel(view, view.question.actorId ?? rId) : '总包';

  let statusCls = 'idle';
  let statusLabel = '待命';

  if (mode === 'demo') {
    statusCls = demoStep === 3 ? 'ask' : demoStep === 5 ? 'done' : 'run';
    statusLabel = demoStep === 3 ? '总包在等你回复' : demoStep === 5 ? '已交付' : '执行中';
  } else {
    switch (view.status) {
      case 'running':
        statusCls = 'run';
        statusLabel = '执行中';
        break;
      case 'waiting':
        statusCls = 'ask';
        statusLabel = `${askerName}在等你回复`;
        break;
      case 'completed':
        statusCls = 'done';
        statusLabel = '已交付';
        break;
      case 'stopped':
        statusCls = 'stop';
        statusLabel = '已停止';
        break;
      default:
        if (tauriAvailable && bridgeError) {
          statusCls = 'stop';
          statusLabel = '连接异常';
        } else {
          statusCls = 'idle';
          statusLabel = tauriAvailable ? (bridgeConnected ? '待命' : '连接中') : '预览模式';
        }
        break;
    }
  }

  const crumbProject = mode === 'demo' ? 'ridgeline' : projectName || 'workspace';
  const crumbTitle =
    mode === 'demo'
      ? '官网暗色模式与移动导航'
      : view.goal
        ? view.goal.replace(/\s+/g, ' ')
        : '新建任务对话';

  return (
    <header className="top-bar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <button
          type="button"
          className={`session-toggle ${sessionsOpen ? 'on' : ''}`}
          onClick={onToggleSessions}
          title={sessionsOpen ? '收起历史会话' : '历史会话与工作区 (/sessions)'}
          aria-label="历史会话与工作区"
          aria-expanded={sessionsOpen}
        >
          <Icon name="menu" />
        </button>
        <svg className="claw" viewBox="0 0 28 28" aria-hidden="true">
          <path fill="currentColor" d="M2 10a8 8 0 0 1 8-8h8a8 8 0 0 1 8 8v6a8 8 0 0 1-8 8h-7l-5 3v-4a8 8 0 0 1-4-7z" />
          <path fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" d="m7 10 2 6 3-5m4 0 3 5 2-6" />
        </svg>
        <b data-tauri-drag-region>ClawMinions</b>
        {mode === 'demo' && <span className="ver" data-tauri-drag-region>DEMO</span>}
        <button
          className={`rail-toggle ${railOpen ? 'on' : ''}`}
          onClick={onToggleRail}
          aria-label="对话与成员列表"
          aria-expanded={railOpen}
          title={railOpen ? '收起对话与成员列表' : '展开对话与成员列表'}
        >
          <Icon name="rail" />
        </button>
      </div>

      <div className="crumb" data-tauri-drag-region>
        {mode === 'live' && tauriAvailable ? (
          <button
            className="proj-btn"
            onClick={onPickWorkspace}
            title={`切换工作区 (${workspacePath})`}
          >
            <Icon name="folder" />
            <span>{crumbProject}</span>
            <Icon name="down" className="ico-xs" />
          </button>
        ) : (
          <span className="proj-btn" data-tauri-drag-region>
            <Icon name="folder" />
            <span>{crumbProject}</span>
          </span>
        )}
        <span className="sep-slash" data-tauri-drag-region>/</span>
        <span className="title" title={crumbTitle} data-tauri-drag-region>
          {crumbTitle}
        </span>
      </div>

      {statusCls === 'ask' && onJumpToAsker ? (
        <button
          type="button"
          className={`stat-pill ${statusCls} clickable`}
          onClick={onJumpToAsker}
          title={`${statusLabel}，点击跳转到我的消息`}
        >
          <Icon name="reply" />
          <span>{statusLabel}</span>
        </button>
      ) : (
        <span className={`stat-pill ${statusCls}`} data-tauri-drag-region>
          {statusLabel}
        </span>
      )}

      <div className="hd-actions" data-tauri-drag-region>
        {mode === 'live' && (
          <button
            className="icon-btn"
            onClick={onOpenModels}
            title="管理与切换本机模型配置"
            aria-label="模型配置"
          >
            <Icon name="model" />
            <span>模型配置</span>
          </button>
        )}
        {mode === 'live' && (view.order.length > 0 || view.items.length > 0) && (
          <button
            className="icon-btn"
            onClick={onNewSession}
            title="开启新会话 (/new)"
            aria-label="新会话"
          >
            <Icon name="plus" />
            <span>新会话</span>
          </button>
        )}
        <button
          className={`icon-btn ${panelOpen ? 'on' : ''}`}
          onClick={onTogglePanel}
          title="展开/收起右侧产物预览"
          aria-label="产物"
          aria-expanded={panelOpen}
        >
          <Icon name="pane" />
          <span>产物</span>
          {hasFiles && !panelOpen && <i className="dot-new" />}
        </button>
      </div>

      {tauriAvailable && <div className="win-controls" aria-label="窗口控制">
        <button
          type="button"
          className="win-btn"
          onClick={handleMinimize}
          title="最小化"
          aria-label="最小化"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.2">
            <path d="M2 6h8" strokeLinecap="round" />
          </svg>
        </button>
        <button
          type="button"
          className="win-btn"
          onClick={handleToggleMaximize}
          title={isMaximized ? '还原窗口' : '最大化'}
          aria-label={isMaximized ? '还原窗口' : '最大化'}
        >
          {isMaximized ? (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.15">
              <rect x="2" y="3.5" width="6.5" height="6.5" rx="1" />
              <path d="M3.8 3.5V2.6a1 1 0 0 1 1-1H9.4a1 1 0 0 1 1 1V7.2a1 1 0 0 1-1 1H8.5" />
            </svg>
          ) : (
            <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.15">
              <rect x="2.2" y="2.2" width="7.6" height="7.6" rx="1.2" />
            </svg>
          )}
        </button>
        <button
          type="button"
          className="win-btn close"
          onClick={handleClose}
          title="关闭"
          aria-label="关闭"
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.25">
            <path d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8" strokeLinecap="round" />
          </svg>
        </button>
      </div>}
    </header>
  );
}
