import React, { useEffect, useState } from 'react';
import type { RunView } from '@claw-view';
import { Icon } from './Icons';
import { getAskerLabel } from '../lib/chatModel';
import { uiTerm } from '../lib/format';
import type { BridgePhase } from '../lib/bridgeSession';
import { isDemoAsking, isDemoDone, type DemoMoment } from '../lib/demoData';
import type { AppMode } from '../types/bridge';

export interface TopBarProps {
  mode: AppMode;
  projectName: string;
  workspacePath: string;
  view: RunView;
  demoMoment: DemoMoment;
  panelOpen: boolean;
  hasFiles: boolean;
  tauriAvailable: boolean;
  bridgeConnected: boolean;
  bridgePhase: BridgePhase;
  bridgeError?: string | null;
  taskError?: string;
  onCommands: () => void;
  onTogglePanel: () => void;
  onPickWorkspace: () => void;
  onNewSession: () => void;
  onOpenLan?: () => void;
  onJumpToAsker?: () => void;
  onMaximizedChange?: (maximized: boolean) => void;
}

export function TopBar({
  mode,
  projectName,
  workspacePath,
  view,
  demoMoment,
  panelOpen,
  hasFiles,
  tauriAvailable,
  bridgeConnected,
  bridgePhase,
  bridgeError,
  taskError,
  onCommands,
  onTogglePanel,
  onPickWorkspace,
  onNewSession,
  onOpenLan,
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

  let statusCls = 'idle';
  let statusLabel = '待命';

  if (mode === 'demo') {
    statusCls = isDemoAsking(demoMoment) ? 'ask' : isDemoDone(demoMoment) ? 'done' : 'run';
    statusLabel = { ask: `待回复 · ${uiTerm('root')}`, done: '已结束', run: '执行中' }[statusCls]!;
  } else if (tauriAvailable && (bridgePhase.kind === 'error' || bridgeError)) {
    statusCls = 'stop';
    statusLabel = '后台服务异常';
  } else if (tauriAvailable && bridgePhase.kind === 'switching_workspace') {
    statusCls = 'idle';
    statusLabel = '切换工作区…';
  } else if (tauriAvailable && (bridgePhase.kind === 'booting' || bridgePhase.kind === 'reconnecting' || !bridgeConnected)) {
    statusCls = 'idle';
    statusLabel = bridgePhase.kind === 'reconnecting' ? '重连中…' : '连接中…';
  } else if (taskError) {
    statusCls = 'stop';
    statusLabel = '执行失败';
  } else {
    switch (view.status) {
      case 'running':
        statusCls = 'run';
        statusLabel = '执行中';
        break;
      case 'waiting':
        statusCls = view.question ? 'ask' : 'idle';
        statusLabel = view.question ? `待回复 · ${getAskerLabel(view) || uiTerm('root')}` : '等待中';
        break;
      case 'completed':
        statusCls = 'done';
        statusLabel = '本轮已结束';
        break;
      case 'stopped':
        statusCls = 'stop';
        statusLabel = '已停止';
        break;
      default:
        statusLabel = tauriAvailable ? '待命' : '预览模式';
        break;
    }
  }

  const crumbProject = mode === 'demo'
    ? 'ridgeline'
    : projectName || (tauriAvailable && bridgePhase.kind !== 'ready' ? '载入工作区…' : 'workspace');
  const crumbTitle =
    mode === 'demo'
      ? '官网暗色模式与移动导航'
      : view.goal
        ? view.goal.replace(/\s+/g, ' ')
        : tauriAvailable && bridgePhase.kind !== 'ready'
          ? '正在连接工作台…'
          : '新建任务对话';

  return (
    <header className="top-bar" data-tauri-drag-region>
      <div className="brand" data-tauri-drag-region>
        <b data-tauri-drag-region>ClawMinions</b>
        {mode === 'demo' && <span className="ver" data-tauri-drag-region>DEMO</span>}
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
          title={`${statusLabel}，前往${uiTerm('inbox')}回复`}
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
        <button className="command-trigger" onClick={onCommands} title="命令面板 (Ctrl+K)"><Icon name="search" /><kbd>Ctrl K</kbd></button>
        {tauriAvailable && mode === 'live' && <button className="icon-btn" onClick={onOpenLan} title="手机连接" aria-label="手机连接"><Icon name="phone" /><span>手机连接</span></button>}
        {mode === 'live' && (view.order.length > 0 || view.items.length > 0) && (
          <button
            className="icon-btn"
            onClick={onNewSession}
            title="开启新会话 (Ctrl+N · /new)"
            aria-label="新会话"
          >
            <Icon name="plus" />
            <span>新会话</span>
          </button>
        )}
        <button
          className={`icon-btn ${panelOpen ? 'on' : ''}`}
          onClick={onTogglePanel}
          title="展开/收起右侧产物预览 (Ctrl+J)"
          aria-label="产物"
          aria-controls={panelOpen ? 'work' : undefined}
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
