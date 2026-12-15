import React from 'react';
import type { RunView } from '@claw-tui/model/view-model';
import { Icon } from './Icons';
import { fmtCacheHit, fmtElapsed, fmtTokens, totalViewTokens } from '../lib/format';
import { DEMO_PHASES, DEMO_TIMES, DEMO_TOKENS } from '../lib/demoData';
import type { AppMode, ModalKind, ModelProfileInfo } from '../types/bridge';

export interface FooterBarProps {
  mode: AppMode;
  view: RunView;
  nowMs: number;
  profiles: ModelProfileInfo[];
  tauriAvailable: boolean;
  // Demo props
  demoStep: number;
  demoPlaying: boolean;
  onSelectDemoStep: (step: number) => void;
  onToggleDemoPlay: () => void;
  // Live props
  onOpenModal: (kind: ModalKind) => void;
  onSwitchMode: (mode: AppMode) => void;
}

export function FooterBar({
  mode,
  view,
  nowMs,
  profiles,
  tauriAvailable,
  demoStep,
  demoPlaying,
  onSelectDemoStep,
  onToggleDemoPlay,
  onOpenModal,
  onSwitchMode,
}: FooterBarProps) {
  if (mode === 'demo') {
    return (
      <footer className="foot-bar">
        <div className="ctl-steps">
          {DEMO_PHASES.map((p, i) => (
            <button
              key={p}
              className={`step-pill ${demoStep === i ? 'on' : ''}`}
              onClick={() => onSelectDemoStep(i)}
            >
              {p}
            </button>
          ))}
        </div>
        <button className="play-btn" onClick={onToggleDemoPlay}>
          {demoPlaying ? '❚❚ 暂停' : '▶ 自动演示'}
        </button>
        {tauriAvailable && (
          <button className="play-btn" onClick={() => onSwitchMode('live')}>
            切回实时工作区
          </button>
        )}
        <div className="ft-right">
          <span className="ft-hint">← → 切换阶段 · Alt+1~9 切换对话 · Ctrl+F 搜索</span>
          <span>
            {DEMO_TIMES[demoStep]} · {DEMO_TOKENS[demoStep]} tok
          </span>
        </div>
      </footer>
    );
  }

  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const elapsedMs =
    view.status === 'idle'
      ? 0
      : view.status === 'running'
        ? Math.max(0, nowMs - view.startedAt)
        : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const tokTotal = totalViewTokens(view);
  const cacheHit = fmtCacheHit(view);

  return (
    <footer className="foot-bar">
      <button className="play-btn" onClick={() => onOpenModal('models')} title="切换模型配置方案">
        <span>模型: {activeProfile ? activeProfile.id : '-'}</span>
      </button>
      <button className="play-btn" onClick={() => onOpenModal('runs')} title="恢复历史运行">
        <Icon name="history" />
        <span>历史</span>
      </button>
      <button className="play-btn" onClick={() => onOpenModal('budget')} title="调整预算与并发上限">
        <Icon name="sliders" />
        <span>预算</span>
      </button>
      <button className="play-btn" onClick={() => onOpenModal('compact')} title="设置自动上下文压缩 (/compact)">
        <Icon name="compact" />
        <span>压缩</span>
      </button>
      <button className="play-btn" onClick={() => onOpenModal('resources')} title="插件 / MCP / 技能">
        <span>扩展</span>
      </button>
      <button className="play-btn" onClick={() => onSwitchMode('demo')} title="切换至 v6.2 交互演示">
        <span>Demo</span>
      </button>
      <div className="ft-right">
        <span className="ft-hint">Alt+1~9 切换对话 · Ctrl+F 搜索 · Esc 返回私聊</span>
        <span>
          {fmtElapsed(elapsedMs)} · {fmtTokens(tokTotal)} tok
          {cacheHit !== '-' ? ` · KV ${cacheHit}` : ''}
        </span>
      </div>
    </footer>
  );
}
