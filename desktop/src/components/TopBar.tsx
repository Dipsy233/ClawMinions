import React from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { Icon } from './Icons';
import { SPIN_FRAMES } from '../lib/format';
import type { AppMode } from '../types/bridge';

export interface TopBarProps {
  mode: AppMode;
  projectName: string;
  workspacePath: string;
  view: RunView;
  demoStep: number;
  frame: number;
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
}

export function TopBar({
  mode,
  projectName,
  workspacePath,
  view,
  demoStep,
  frame,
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
}: TopBarProps) {
  const sp = SPIN_FRAMES[frame % SPIN_FRAMES.length]!;

  let statusCls = 'idle';
  let statusLabel = '待命';

  if (mode === 'demo') {
    statusCls = demoStep === 3 ? 'ask' : demoStep === 5 ? 'done' : 'run';
    statusLabel = demoStep === 3 ? '◆ 总包在等你回复' : demoStep === 5 ? '✓ 已交付' : `${sp} 执行中`;
  } else {
    switch (view.status) {
      case 'running':
        statusCls = 'run';
        statusLabel = `${sp} 执行中`;
        break;
      case 'waiting':
        statusCls = 'ask';
        statusLabel = '◆ 总包在等你回复';
        break;
      case 'completed':
        statusCls = 'done';
        statusLabel = '✓ 已交付';
        break;
      case 'stopped':
        statusCls = 'stop';
        statusLabel = '✗ 已停止';
        break;
      default:
        if (tauriAvailable && bridgeError) {
          statusCls = 'stop';
          statusLabel = '✗ 连接异常';
        } else {
          statusCls = 'idle';
          statusLabel = tauriAvailable ? (bridgeConnected ? '○ 待命' : `${sp} 连接中`) : '○ 预览模式';
        }
        break;
    }
  }

  const crumbProject = mode === 'demo' ? 'ridgeline' : projectName || 'workspace';
  const crumbTitle =
    mode === 'demo'
      ? '官网暗色模式与移动导航'
      : view.goal
        ? view.goal.replace(/\s+/g, ' ').slice(0, 56)
        : '新建任务对话';

  return (
    <header className="top-bar">
      <div className="brand">
        <button
          type="button"
          className={`session-toggle ${sessionsOpen ? 'on' : ''}`}
          onClick={onToggleSessions}
          title={sessionsOpen ? '收起会话列表' : '展开按目录分组的会话列表'}
        >
          <Icon name="menu" />
        </button>
        <span className="claw">(\/)</span>
        <b>ClawMinions</b>
        {mode === 'demo' && <span className="ver">DEMO</span>}
      </div>

      <div className="crumb">
        {mode === 'live' && tauriAvailable ? (
          <button
            className="proj-btn"
            onClick={onPickWorkspace}
            title={`切换工作区 (${workspacePath})`}
          >
            <Icon name="folder" />
            <span>{crumbProject}</span>
          </button>
        ) : (
          <span className="proj-btn" style={{ cursor: 'default' }}>
            {crumbProject}
          </span>
        )}
        <span className="sep-slash">/</span>
        <span className="title" title={crumbTitle}>
          {crumbTitle}
        </span>
      </div>

      <span className={`stat-pill ${statusCls}`}>{statusLabel}</span>

      <div className="hd-actions">
        {mode === 'live' && (
          <button
            className="icon-btn"
            onClick={onOpenModels}
            title="管理与切换本机模型配置"
          >
            <Icon name="sliders" />
            <span>模型配置</span>
          </button>
        )}
        {mode === 'live' && (view.order.length > 0 || view.items.length > 0) && (
          <button
            className="icon-btn"
            onClick={onNewSession}
            title="开启新会话 (/new)"
          >
            <Icon name="plus" />
            <span>新会话</span>
          </button>
        )}
        <button
          className={`icon-btn ${railOpen ? 'on' : ''}`}
          onClick={onToggleRail}
          title="显示/隐藏成员与文件列表"
        >
          <Icon name="rail" />
          <span>成员列表</span>
        </button>
        <button
          className={`icon-btn ${panelOpen ? 'on' : ''}`}
          onClick={onTogglePanel}
          title="展开/收起右侧产物预览"
        >
          <Icon name="pane" />
          <span>
            产物
            {hasFiles && !panelOpen && <span className="dot-new" style={{ marginLeft: 5 }} />}
          </span>
        </button>
      </div>
    </header>
  );
}
