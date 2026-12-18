import React, { useEffect, useState } from 'react';
import { Icon } from '../Icons';
import { playDmChime } from '../../lib/sound';
import type { LimitsConfig } from '../../types/bridge';

const RETRY_DEFAULTS = {
  maxRetries: 2,
  requestTimeoutSec: 300,
  streamIdleTimeoutSec: 90,
  retryBaseDelayMs: 1000,
  maxRetryDelaySec: 30,
  maxSteps: 0,
  maxTurns: 0,
} as const;

const msToSec = (ms: number | undefined, fallbackSec: number): number =>
  ms && Number.isFinite(ms) && ms > 0 ? Math.max(1, Math.round(ms / 1000)) : fallbackSec;

export interface BudgetModalBodyProps {
  limits: LimitsConfig;
  soundEnabled: boolean;
  busy: boolean;
  setBusy: (v: boolean) => void;
  setError: (v: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onToggleSound: () => void;
  onUpdateLimits: (patch: LimitsConfig, persist: boolean) => Promise<void>;
  onSaved: () => void;
}

export function BudgetModalBody({
  limits,
  soundEnabled,
  busy,
  setBusy,
  setError,
  onDirtyChange,
  onToggleSound,
  onUpdateLimits,
  onSaved,
}: BudgetModalBodyProps) {
  const [maxTokensStr, setMaxTokensStr] = useState(String(limits.limits?.maxTokens ?? 0));
  const [maxConcurrentStr, setMaxConcurrentStr] = useState(String(limits.limits?.maxConcurrent ?? 4));
  const [maxMinionsStr, setMaxMinionsStr] = useState(String(limits.limits?.maxMinions ?? 0));
  const [maxStepsStr, setMaxStepsStr] = useState(String(limits.maxSteps ?? RETRY_DEFAULTS.maxSteps));
  const [maxTurnsStr, setMaxTurnsStr] = useState(String(limits.limits?.maxTurns ?? RETRY_DEFAULTS.maxTurns));
  const [maxRetriesStr, setMaxRetriesStr] = useState(String(limits.maxRetries ?? RETRY_DEFAULTS.maxRetries));
  const [reqTimeoutSecStr, setReqTimeoutSecStr] = useState(
    String(msToSec(limits.requestTimeoutMs, RETRY_DEFAULTS.requestTimeoutSec)),
  );
  const [idleTimeoutSecStr, setIdleTimeoutSecStr] = useState(
    String(msToSec(limits.streamIdleTimeoutMs, RETRY_DEFAULTS.streamIdleTimeoutSec)),
  );
  const [retryBaseDelayStr, setRetryBaseDelayStr] = useState(
    String(limits.retryBaseDelayMs ?? RETRY_DEFAULTS.retryBaseDelayMs),
  );
  const [maxRetryDelaySecStr, setMaxRetryDelaySecStr] = useState(
    String(msToSec(limits.maxRetryDelayMs, RETRY_DEFAULTS.maxRetryDelaySec)),
  );

  useEffect(() => {
    setMaxTokensStr(String(limits.limits?.maxTokens ?? 0));
    setMaxConcurrentStr(String(limits.limits?.maxConcurrent ?? 4));
    setMaxMinionsStr(String(limits.limits?.maxMinions ?? 0));
    setMaxStepsStr(String(limits.maxSteps ?? RETRY_DEFAULTS.maxSteps));
    setMaxTurnsStr(String(limits.limits?.maxTurns ?? RETRY_DEFAULTS.maxTurns));
    setMaxRetriesStr(String(limits.maxRetries ?? RETRY_DEFAULTS.maxRetries));
    setReqTimeoutSecStr(String(msToSec(limits.requestTimeoutMs, RETRY_DEFAULTS.requestTimeoutSec)));
    setIdleTimeoutSecStr(String(msToSec(limits.streamIdleTimeoutMs, RETRY_DEFAULTS.streamIdleTimeoutSec)));
    setRetryBaseDelayStr(String(limits.retryBaseDelayMs ?? RETRY_DEFAULTS.retryBaseDelayMs));
    setMaxRetryDelaySecStr(String(msToSec(limits.maxRetryDelayMs, RETRY_DEFAULTS.maxRetryDelaySec)));
  }, [limits]);

  const budgetDirty =
    maxTokensStr !== String(limits.limits?.maxTokens ?? 0) ||
    maxConcurrentStr !== String(limits.limits?.maxConcurrent ?? 4) ||
    maxMinionsStr !== String(limits.limits?.maxMinions ?? 0) ||
    maxStepsStr !== String(limits.maxSteps ?? RETRY_DEFAULTS.maxSteps) ||
    maxTurnsStr !== String(limits.limits?.maxTurns ?? RETRY_DEFAULTS.maxTurns) ||
    maxRetriesStr !== String(limits.maxRetries ?? RETRY_DEFAULTS.maxRetries) ||
    reqTimeoutSecStr !== String(msToSec(limits.requestTimeoutMs, RETRY_DEFAULTS.requestTimeoutSec)) ||
    idleTimeoutSecStr !== String(msToSec(limits.streamIdleTimeoutMs, RETRY_DEFAULTS.streamIdleTimeoutSec)) ||
    retryBaseDelayStr !== String(limits.retryBaseDelayMs ?? RETRY_DEFAULTS.retryBaseDelayMs) ||
    maxRetryDelaySecStr !== String(msToSec(limits.maxRetryDelayMs, RETRY_DEFAULTS.maxRetryDelaySec));

  useEffect(() => {
    onDirtyChange(budgetDirty);
    return () => onDirtyChange(false);
  }, [budgetDirty, onDirtyChange]);

  const resetRetryDefaults = () => {
    setMaxRetriesStr(String(RETRY_DEFAULTS.maxRetries));
    setReqTimeoutSecStr(String(RETRY_DEFAULTS.requestTimeoutSec));
    setIdleTimeoutSecStr(String(RETRY_DEFAULTS.streamIdleTimeoutSec));
    setRetryBaseDelayStr(String(RETRY_DEFAULTS.retryBaseDelayMs));
    setMaxRetryDelaySecStr(String(RETRY_DEFAULTS.maxRetryDelaySec));
    setMaxStepsStr(String(RETRY_DEFAULTS.maxSteps));
    setMaxTurnsStr(String(RETRY_DEFAULTS.maxTurns));
  };

  const handleSaveLimits = async (persist: boolean) => {
    setBusy(true);
    setError('');
    try {
      const maxTokens = Math.max(0, Math.floor(Number(maxTokensStr) || 0));
      const maxConcurrent = Math.max(1, Math.floor(Number(maxConcurrentStr) || 4));
      const maxMinions = Math.max(0, Math.floor(Number(maxMinionsStr) || 0));
      const maxSteps = Math.max(0, Math.floor(Number(maxStepsStr) || 0));
      const maxTurns = Math.max(0, Math.floor(Number(maxTurnsStr) || 0));
      const maxRetries = Math.min(20, Math.max(0, Math.floor(Number(maxRetriesStr) || 0)));
      const reqTimeoutSec = Math.max(5, Math.floor(Number(reqTimeoutSecStr) || RETRY_DEFAULTS.requestTimeoutSec));
      const idleTimeoutSec = Math.max(5, Math.floor(Number(idleTimeoutSecStr) || RETRY_DEFAULTS.streamIdleTimeoutSec));
      const retryBaseDelayMs = Math.max(100, Math.floor(Number(retryBaseDelayStr) || RETRY_DEFAULTS.retryBaseDelayMs));
      const maxRetryDelaySec = Math.max(1, Math.floor(Number(maxRetryDelaySecStr) || RETRY_DEFAULTS.maxRetryDelaySec));
      await onUpdateLimits(
        {
          limits: {
            maxTokens,
            warnTokens: maxTokens > 0 ? Math.floor(maxTokens * 0.8) : 0,
            maxConcurrent,
            maxMinions,
            maxTurns,
          },
          maxSteps,
          maxRetries,
          requestTimeoutMs: reqTimeoutSec * 1000,
          streamIdleTimeoutMs: idleTimeoutSec * 1000,
          retryBaseDelayMs,
          maxRetryDelayMs: Math.max(retryBaseDelayMs, maxRetryDelaySec * 1000),
        },
        persist,
      );
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="fsec">
        <div className="fsec-head">
          <strong>请求超时与自动重试</strong>
          <span style={{ flex: 1 }} />
          <button type="button" className="play-btn" disabled={busy} onClick={resetRetryDefaults}>
            恢复默认
          </button>
        </div>
        <div className="fgrid-3">
          <div className="ffield">
            <label htmlFor="set-max-retries">最大重试次数</label>
            <div className="finput-suffix">
              <input
                id="set-max-retries"
                type="number"
                min={0}
                max={20}
                step={1}
                className="finput mono"
                value={maxRetriesStr}
                onChange={(e) => setMaxRetriesStr(e.target.value)}
              />
              <span className="d">次</span>
            </div>
          </div>
          <div className="ffield">
            <label htmlFor="set-req-timeout">单次请求超时</label>
            <div className="finput-suffix">
              <input
                id="set-req-timeout"
                type="number"
                min={5}
                step={5}
                className="finput mono"
                value={reqTimeoutSecStr}
                onChange={(e) => setReqTimeoutSecStr(e.target.value)}
              />
              <span className="d">秒</span>
            </div>
          </div>
          <div className="ffield">
            <label htmlFor="set-idle-timeout">流式空闲超时</label>
            <div className="finput-suffix">
              <input
                id="set-idle-timeout"
                type="number"
                min={5}
                step={5}
                className="finput mono"
                value={idleTimeoutSecStr}
                onChange={(e) => setIdleTimeoutSecStr(e.target.value)}
              />
              <span className="d">秒</span>
            </div>
          </div>
        </div>
        <div className="fgrid-2">
          <div className="ffield">
            <label htmlFor="set-retry-base">首次重试退避（毫秒）</label>
            <div className="finput-suffix">
              <input
                id="set-retry-base"
                type="number"
                min={100}
                step={100}
                className="finput mono"
                value={retryBaseDelayStr}
                onChange={(e) => setRetryBaseDelayStr(e.target.value)}
              />
              <span className="d">ms</span>
            </div>
          </div>
          <div className="ffield">
            <label htmlFor="set-retry-max">最大退避等待（秒）</label>
            <div className="finput-suffix">
              <input
                id="set-retry-max"
                type="number"
                min={1}
                step={1}
                className="finput mono"
                value={maxRetryDelaySecStr}
                onChange={(e) => setMaxRetryDelaySecStr(e.target.value)}
              />
              <span className="d">秒</span>
            </div>
          </div>
        </div>
        <div className="compact-note">
          默认：超时 300 秒 / 流式空闲 90 秒 / 重试 2 次（1000ms 起指数退避，上限 30 秒）；填 0 关闭自动重试。
        </div>
      </div>

      <div className="fsec">
        <div className="fsec-head">
          <strong>预算与并发上限</strong>
        </div>
        <div className="fgrid-3">
          <div className="ffield">
            <label htmlFor="set-max-tokens">Token 上限（0=不限）</label>
            <input
              id="set-max-tokens"
              type="number"
              min={0}
              className="finput mono"
              value={maxTokensStr}
              onChange={(e) => setMaxTokensStr(e.target.value)}
            />
          </div>
          <div className="ffield">
            <label htmlFor="set-max-conc">最大并发请求</label>
            <input
              id="set-max-conc"
              type="number"
              min={1}
              className="finput mono"
              title="所有成员请求统一入队按序并发"
              value={maxConcurrentStr}
              onChange={(e) => setMaxConcurrentStr(e.target.value)}
            />
          </div>
          <div className="ffield">
            <label htmlFor="set-max-minions">成员上限（0=不限）</label>
            <input
              id="set-max-minions"
              type="number"
              min={0}
              className="finput mono"
              value={maxMinionsStr}
              onChange={(e) => setMaxMinionsStr(e.target.value)}
            />
          </div>
        </div>
        <div className="compact-note">
          最大并发请求：所有成员请求统一入队按序并发，超出上限时自动排队等待模型请求槽位。
        </div>
      </div>

      <div className="fsec">
        <div className="fsec-head">
          <strong>高级运行限制（0 = 不限）</strong>
          <span style={{ flex: 1 }} />
          <button type="button" className="play-btn" onClick={() => { setMaxStepsStr('0'); setMaxTurnsStr('0'); }}>
            恢复不限
          </button>
        </div>
        <div className="fgrid-2">
          <div className="ffield">
            <label htmlFor="set-max-steps">单次唤醒最大步数（maxSteps）</label>
            <input
              id="set-max-steps"
              type="number"
              min={0}
              className="finput mono"
              value={maxStepsStr}
              onChange={(e) => setMaxStepsStr(e.target.value)}
            />
            <div className="compact-note" style={{ marginTop: 4 }}>
              默认 0 不限制；推荐日常留 0，仅在黑盒测试或防长链路时特调（若本机旧配置为 20 可直接改为 0）。
            </div>
          </div>
          <div className="ffield">
            <label htmlFor="set-max-turns">全局最大唤醒轮次（maxTurns）</label>
            <input
              id="set-max-turns"
              type="number"
              min={0}
              className="finput mono"
              value={maxTurnsStr}
              onChange={(e) => setMaxTurnsStr(e.target.value)}
            />
            <div className="compact-note" style={{ marginTop: 4 }}>
              默认 0 不限制；控制整次任务累计唤醒上限，与上下文压缩的“单成员请求次数”区分。
            </div>
          </div>
        </div>
      </div>

      <div className="fsec compact-settings">
        <div className="fsec-head">
          <strong>消息提醒</strong>
        </div>
        <div className="modal-row" style={{ cursor: 'default' }}>
          <div className="grow">
            <div>私聊声音提示</div>
            <div className="sub">成员向你私聊、请示或交付结果时播放提示音</div>
          </div>
          <button
            type="button"
            className="play-btn"
            onClick={() => playDmChime(true)}
            title="试听提示音"
          >
            <Icon name="volume" className="ico-xs" />
            <span>试听</span>
          </button>
          <input
            type="checkbox"
            role="switch"
            aria-label="私聊声音提示"
            checked={soundEnabled}
            onChange={onToggleSound}
          />
        </div>
      </div>

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 2 }}>
        <button className="play-btn" disabled={busy} onClick={() => void handleSaveLimits(false)}>
          仅本次生效
        </button>
        <button className="send-pill" disabled={busy} onClick={() => void handleSaveLimits(true)}>
          保存至 limits.json
        </button>
      </div>
    </>
  );
}
