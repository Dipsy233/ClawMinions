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
        <button className="play-btn demo-play" onClick={onToggleDemoPlay}>
          <Icon name={demoPlaying ? 'pause' : 'play'} />
          {demoPlaying ? '暂停演示' : '自动演示'}
        </button>
        <div className="ctl-steps" role="group" aria-label="演示阶段" title="← → 切换阶段">
          {DEMO_PHASES.map((p, i) => (
            <button
              key={p}
              className={`step-pill ${demoStep === i ? 'on' : ''}`}
              aria-pressed={demoStep === i}
              onClick={() => onSelectDemoStep(i)}
            >
              {p}
            </button>
          ))}
        </div>
        {tauriAvailable && (
          <button className="play-btn" onClick={() => onSwitchMode('live')}>
            <Icon name="back" /> 返回工作区
          </button>
        )}
        <div className="ft-right" title="← → 切换阶段 · Alt+1~9 切换对话 · Ctrl+F 搜索">
          <Icon name="clock" className="ico-xs" />
          {DEMO_TIMES[demoStep]} · {DEMO_TOKENS[demoStep]} tok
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
      <button
        className="play-btn ft-model"
        onClick={() => onOpenModal('models')}
        title={activeProfile ? `切换模型配置 · ${activeProfile.id}` : '配置模型'}
      >
        <Icon name="model" />
        <span>{activeProfile ? activeProfile.id : '配置模型'}</span>
        <Icon name="up" className="ico-xs" />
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
        <Icon name="extensions" />
        <span>扩展</span>
      </button>
      <button className="play-btn" onClick={() => onSwitchMode('demo')} title="切换至交互演示">
        <Icon name="play" />
        <span>Demo</span>
      </button>
      <div className="ft-right" title="Alt+1~9 切换对话 · Ctrl+F 搜索 · Esc 返回我的消息">
        <Icon name="clock" className="ico-xs" />
        {fmtElapsed(elapsedMs)} · {fmtTokens(tokTotal)} tok
        {cacheHit !== '-' ? ` · KV ${cacheHit}` : ''}
      </div>
    </footer>
  );
}
