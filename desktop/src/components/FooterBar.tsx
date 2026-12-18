import React from 'react';
import { useClock } from '../hooks/useClock';
import { getTeamThroughput, type RunView } from '@claw-view';
import { Icon } from './Icons';
import { fmtCacheHit, fmtElapsed, fmtTokens, fmtTps, TEAM_AVERAGE_TPS_HINT, TEAM_REALTIME_TPS_HINT, totalViewTokens } from '../lib/format';
import { DEMO_PHASES, DEMO_TIMES, DEMO_TOKENS, DEMO_TPS } from '../lib/demoData';
import type { BridgePhase } from '../lib/bridgeSession';
import type { AppMode, ModalKind, ModelProfileInfo } from '../types/bridge';

export interface FooterBarProps {
  mode: AppMode;
  view: RunView;
  active: boolean;
  profiles: ModelProfileInfo[];
  tauriAvailable: boolean;
  bridgePhase?: BridgePhase;
  pluginSlots?: import('../types/bridge').PluginUiContribution[];
  onRunPluginCommand?: (command: string, args?: string) => Promise<unknown>;
  onNotify?: (msg: string, err?: boolean) => void;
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
  active,
  profiles,
  tauriAvailable,
  bridgePhase,
  pluginSlots = [],
  onRunPluginCommand,
  onNotify,
  demoStep,
  demoPlaying,
  onSelectDemoStep,
  onToggleDemoPlay,
  onOpenModal,
  onSwitchMode,
}: FooterBarProps) {
  const nowMs = useClock(active);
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
          <span className={`ft-rate ${demoStep > 0 ? 'on' : ''}`}>{DEMO_TPS[demoStep]}</span>
          <span className="ft-sep">·</span>
          <Icon name="clock" className="ico-xs" />
          {DEMO_TIMES[demoStep]} · {DEMO_TOKENS[demoStep]} tok
        </div>
      </footer>
    );
  }

  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const loadingConfig = tauriAvailable && bridgePhase !== undefined && bridgePhase.kind !== 'ready' && bridgePhase.kind !== 'error';
  const elapsedMs =
    view.status === 'idle'
      ? 0
      : view.status === 'running'
        ? Math.max(0, nowMs - view.startedAt)
        : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const tokTotal = totalViewTokens(view);
  const cacheHit = fmtCacheHit(view);
  const rates = getTeamThroughput(view, nowMs);

  return (
    <footer className="foot-bar">
      <button
        className="play-btn ft-model"
        disabled={loadingConfig}
        onClick={() => onOpenModal('models')}
        title={loadingConfig ? '正在载入本机模型配置…' : activeProfile ? `切换模型配置 · ${activeProfile.id}` : '配置模型'}
      >
        <Icon name="model" />
        <span>{loadingConfig ? '载入配置…' : activeProfile ? activeProfile.id : '配置模型'}</span>
        <Icon name="up" className="ico-xs" />
      </button>
      <button className="play-btn" onClick={() => onOpenModal('runs')} title="恢复历史运行 (/resume)">
        <Icon name="history" />
        <span>恢复运行</span>
      </button>
      {pluginSlots.length > 0 && onRunPluginCommand && (
        <div className="ft-plugin-slots">
          {pluginSlots.slice(0, 3).map((slot) => {
            if (slot.kind === 'card') {
              const toneClass = slot.tone && slot.tone !== 'default' ? `is-${slot.tone}` : '';
              return (
                <span
                  key={`${slot.pluginId}:${slot.id}`}
                  className={`ext-badge-pill ${toneClass}`}
                  title={slot.description || slot.title}
                >
                  <span>{slot.title}</span>
                  {slot.badge && <strong>{slot.badge}</strong>}
                </span>
              );
            }
            if (slot.kind === 'action') {
              return (
                <button
                  key={`${slot.pluginId}:${slot.id}`}
                  type="button"
                  className="play-btn"
                  disabled={!tauriAvailable}
                  title={slot.description || `执行 /${slot.command}`}
                  onClick={() => {
                    void onRunPluginCommand(slot.command, slot.defaultArgs ?? '').catch((err) => {
                      onNotify?.(err instanceof Error ? err.message : String(err), true);
                    });
                  }}
                >
                  <Icon name="terminal" className="ico-xs" />
                  <span>{slot.label}</span>
                </button>
              );
            }
            return null;
          })}
        </div>
      )}
      <div className="ft-right">
        <span className={`ft-rate ${(rates.realtimeTps ?? 0) > 0 ? 'on' : ''}`} title={TEAM_REALTIME_TPS_HINT}>
          实时 {fmtTps(rates.realtimeTps, true)}
        </span>
        <span className="ft-rate" title={TEAM_AVERAGE_TPS_HINT}>
          平均 {fmtTps(rates.averageTps)}
        </span>
        <span className="ft-sep">·</span>
        <Icon name="clock" className="ico-xs" />
        {fmtElapsed(elapsedMs)} · {fmtTokens(tokTotal)} tok
        {cacheHit !== '-' ? ` · KV ${cacheHit}` : ''}
      </div>
    </footer>
  );
}
