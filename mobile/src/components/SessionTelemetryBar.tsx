import { useEffect, useState } from 'react';
import {
  getTeamThroughput,
  isRunCostKnown,
  rootId,
  type RunView,
} from '@claw-view';
import {
  actorLabel,
  fmtCacheHit,
  fmtCost,
  fmtElapsed,
  fmtRunCost,
  fmtTokens,
  fmtTps,
  totalModelRequests,
  totalReworkOrRetries,
  totalViewTokens,
} from '@claw-web/lib/format';
import { Icon } from '@claw-web/components/Icons';

function useLiveClock(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        setNow(Date.now());
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

export interface SessionTelemetryBarProps {
  view: RunView;
  variant?: 'ribbon' | 'slim';
}

export function SessionTelemetryBar({ view, variant = 'ribbon' }: SessionTelemetryBarProps) {
  const [expanded, setExpanded] = useState(false);
  const isRunning = view.status === 'running';
  const nowMs = useLiveClock(isRunning);

  const hasActivity = Boolean(view.runId) && (view.status !== 'idle' || totalViewTokens(view) > 0 || totalModelRequests(view) > 0);
  if (!hasActivity) return null;

  const elapsedMs = view.status === 'idle'
    ? 0
    : isRunning
      ? Math.max(0, nowMs - view.startedAt)
      : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const rates = getTeamThroughput(view, nowMs);
  const tokTotal = totalViewTokens(view);
  const cacheHit = fmtCacheHit(view);
  const costKnown = isRunCostKnown(view);
  const costText = fmtRunCost(view);
  const primaryTps = isRunning && rates.realtimeTps !== undefined
    ? fmtTps(rates.realtimeTps, true)
    : rates.averageTps !== undefined
      ? fmtTps(rates.averageTps)
      : fmtTps(rates.realtimeTps, true);
  const tpsActive = isRunning && (rates.realtimeTps ?? 0) > 0;
  const cacheHighlight = cacheHit !== '-' && cacheHit !== '0%';

  if (variant === 'slim') {
    return (
      <div className="telemetry-slim" role="status" aria-label="会话实时指标">
        <span className={`tel-val ${tpsActive ? 'is-live' : ''}`}>⚡ {primaryTps}</span>
        <span className="tel-sep">·</span>
        <span className={`tel-val ${cacheHighlight ? 'is-cache' : ''}`}>KV {cacheHit}</span>
        <span className="tel-sep">·</span>
        <span className="tel-val">{fmtTokens(tokTotal)} tok</span>
        <span className="tel-sep">·</span>
        <span className="tel-val">{fmtElapsed(elapsedMs)}</span>
        {costKnown && (
          <>
            <span className="tel-sep">·</span>
            <span className="tel-val">{costText}</span>
          </>
        )}
      </div>
    );
  }

  const reqCount = totalModelRequests(view);
  const retries = totalReworkOrRetries(view);
  const rId = rootId(view);
  const memberList = view.order
    .map(id => view.members[id])
    .filter((m): m is NonNullable<typeof m> => Boolean(m && m.status !== 'retired'));
  const maxMemberTok = Math.max(1, ...memberList.map(m => m.usage.total));
  const savedCostKnown = view.pricing.anyCachePriced && view.savedCacheCost > 0;

  return (
    <div className={`telemetry-wrap ${expanded ? 'is-open' : ''}`}>
      <button
        type="button"
        className="telemetry-ribbon"
        aria-expanded={expanded}
        aria-label="展开或收起会话详细运行指标"
        onClick={() => setExpanded(v => !v)}
      >
        <div className="tel-cell">
          <span className="tel-label">{isRunning ? '速率' : '均速'}</span>
          <strong className={`tel-val ${tpsActive ? 'is-live' : ''}`}>
            {primaryTps.replace(' tok/s', '')}
            <small>t/s</small>
          </strong>
        </div>
        <div className="tel-cell">
          <span className="tel-label">KV 缓存</span>
          <strong className={`tel-val ${cacheHighlight ? 'is-cache' : ''}`}>{cacheHit}</strong>
        </div>
        <div className="tel-cell">
          <span className="tel-label">Token</span>
          <strong className="tel-val">{fmtTokens(tokTotal)}</strong>
        </div>
        <div className="tel-cell">
          <span className="tel-label">{costKnown ? costText.replace(/^≈\s*/, '') : '耗时'}</span>
          <strong className="tel-val">{fmtElapsed(elapsedMs)}</strong>
        </div>
        <Icon name={expanded ? 'up' : 'down'} className="ico-xs tel-chev" />
      </button>

      {expanded && (
        <div className="telemetry-detail">
          <div className="tel-detail-grid">
            <div className="tel-kv">
              <span>实时速率</span>
              <strong>{fmtTps(rates.realtimeTps, true)}</strong>
            </div>
            <div className="tel-kv">
              <span>平均速率</span>
              <strong>{fmtTps(rates.averageTps)}</strong>
            </div>
            <div className="tel-kv">
              <span>模型请求</span>
              <strong>{reqCount} 次</strong>
            </div>
            <div className="tel-kv">
              <span>峰值并发</span>
              <strong>{view.peakConcurrent || 0}</strong>
            </div>
            <div className="tel-kv">
              <span>估算费用</span>
              <strong>{costKnown ? costText : '未定价'}</strong>
            </div>
            <div className="tel-kv">
              <span>{savedCostKnown ? '缓存节省' : '重试 / 返工'}</span>
              <strong>{savedCostKnown ? fmtCost(view.savedCacheCost, true) : `${retries} 次`}</strong>
            </div>
          </div>

          {memberList.length > 0 && (
            <div className="tel-members">
              {memberList.map(m => {
                const ratio = Math.min(100, Math.round((m.usage.total / maxMemberTok) * 100));
                const cachePct = m.usage.cacheReported && m.usage.input > 0
                  ? Math.round((Math.min(m.usage.cached, m.usage.input) / m.usage.input) * 100)
                  : null;
                return (
                  <div key={m.id} className="tel-member-row">
                    <div className="tel-member-head">
                      <span className="tel-member-name">
                        {m.id === rId ? '领队' : actorLabel(view, m.id)}
                      </span>
                      <span className="tel-member-meta">
                        {fmtTokens(m.usage.total)} tok
                        {cachePct !== null ? ` · KV ${cachePct}%` : ''}
                        {m.modelMs > 0 ? ` · ${fmtElapsed(m.modelMs)}` : ''}
                      </span>
                    </div>
                    <div className="tel-bar-track">
                      <span
                        className={`tel-bar-fill ${m.status === 'running' ? 'is-live' : ''}`}
                        style={{ width: `${Math.max(m.usage.total > 0 ? 4 : 0, ratio)}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
