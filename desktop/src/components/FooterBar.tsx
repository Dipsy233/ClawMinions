import React from 'react';
import { useClock } from '../hooks/useClock';
import { getTeamThroughput, type RunView } from '@claw-view';
import { Icon } from './Icons';
import { cacheHitPercentages, fmtElapsed, fmtTokens, fmtTps, TEAM_AVERAGE_TPS_HINT, TEAM_REALTIME_TPS_HINT, totalViewTokens } from '../lib/format';
import { DEMO_PHASES, DEMO_TIMES, DEMO_TOKENS, DEMO_TPS } from '../lib/demoData';
import type { BridgePhase } from '../lib/bridgeSession';
import type { AppMode, ModalKind, ModelProfileInfo } from '../types/bridge';

export interface FooterBarProps {
  mode: AppMode;
  view: RunView;
  active: boolean;
  onOpenLedger: () => void;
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

function liveUsage(view: RunView, nowMs: number) {
  const { realtimeTps, averageTps } = getTeamThroughput(view, nowMs);
  const showAverage = averageTps !== undefined && (view.status !== 'running' || realtimeTps === undefined);
  const end = view.status === 'running' ? nowMs : view.lastAt || nowMs;
  return {
    rate: showAverage ? fmtTps(averageTps) : fmtTps(realtimeTps, true),
    rateHint: showAverage ? `平均速率 · ${TEAM_AVERAGE_TPS_HINT}` : `实时速率 · ${TEAM_REALTIME_TPS_HINT}`,
    elapsed: fmtElapsed(view.status === 'idle' ? 0 : end - view.startedAt),
    tokens: fmtTokens(totalViewTokens(view)),
    cacheHit: cacheHitPercentages(view),
  };
}

export function FooterBar({
  mode,
  view,
  active,
  onOpenLedger,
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
  const { rate, rateHint, elapsed, tokens, cacheHit } = mode === 'demo'
    ? {
        rate: demoStep > 0 ? DEMO_TPS[demoStep] : fmtTps(undefined),
        rateHint: '团队输出速率（演示）',
        elapsed: DEMO_TIMES[demoStep],
        tokens: DEMO_TOKENS[demoStep],
        cacheHit: undefined,
      }
    : liveUsage(view, nowMs);
  const cacheHint = cacheHit && [
    `累计输入缓存命中率 ${cacheHit.overall}%`,
    cacheHit.latest !== undefined && `最近一次 ${cacheHit.latest}%`,
  ].filter(Boolean).join(' · ');
  const usage = (
    <div className="ft-right">
      <span className="ft-rate" title={rateHint} role="img" aria-label={`${rateHint.split(' · ')[0]} ${rate}`}>
        <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" aria-hidden="true">
          <path d="M9.5 1.5 2.75 9h4.5l-.75 5.5L13.25 7h-4.5z" />
        </svg>
        {rate}
      </span>
      <span className="ft-elapsed" title="总用时"><Icon name="clock" className="ico-xs" />{elapsed}</span>
      <button
        type="button"
        className="ledger-link"
        title="查看统计账本"
        aria-label={`${tokens} tokens，查看统计账本`}
        onClick={onOpenLedger}
      >
        <Icon name="chart" className="ico-xs" />{tokens} tokens
      </button>
      {cacheHit && (
        <span className="ft-cache" title={cacheHint} role="img" aria-label={cacheHint}>
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M8 1.75v7m-3-3 3 3 3-3M2 9v3.5A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V9" />
          </svg>
          {cacheHit.overall}%
        </span>
      )}
    </div>
  );

  if (mode === 'demo') {
    const playLabel = demoPlaying ? '暂停演示' : '自动演示';
    return (
      <footer className="foot-bar">
        <button className="play-btn demo-play" title={playLabel} onClick={onToggleDemoPlay}>
          <Icon name={demoPlaying ? 'pause' : 'play'} />
          <span>{playLabel}</span>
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
          <button className="play-btn demo-back" title="返回工作区" onClick={() => onSwitchMode('live')}>
            <Icon name="back" /><span>返回工作区</span>
          </button>
        )}
        {usage}
      </footer>
    );
  }

  const activeProfile = profiles.find((p) => p.active) ?? profiles[0];
  const loadingConfig = tauriAvailable && bridgePhase !== undefined && bridgePhase.kind !== 'ready' && bridgePhase.kind !== 'error';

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
      {usage}
    </footer>
  );
}
