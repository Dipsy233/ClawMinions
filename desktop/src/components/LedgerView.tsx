import React from 'react';
import { type RunView, getTeamThroughput, rootId } from '@claw-view';
import { Avatar } from './Avatar';
import { resolveMemberVisual } from '../lib/avatars';
import {
  actorLabel,
  fmtCacheHit,
  fmtElapsed,
  fmtMemberCost,
  fmtRunCost,
  fmtTokens,
  fmtTps,
  TEAM_AVERAGE_TPS_HINT,
  TEAM_REALTIME_TPS_HINT,
  totalModelRequests,
  totalReworkOrRetries,
  totalViewTokens,
  type TouchedFileEntry,
} from '../lib/format';
import { DEMO_CREW, DEMO_TIMES, DEMO_TOKENS } from '../lib/demoData';
import type { AppMode } from '../types/bridge';

export interface LedgerViewProps {
  mode: AppMode;
  view: RunView;
  touchedFiles: TouchedFileEntry[];
  demoStep: number;
  active: boolean;
}

import { useClock } from '../hooks/useClock';

export function LedgerView({ mode, view, touchedFiles, demoStep, active }: LedgerViewProps) {
  const nowMs = useClock(active);
  if (mode === 'demo') {
    const lanes: Array<[number, string, string, Array<[string, number]>]> = [
      [0, '2.1k', '$0.04', [['var(--y)', 16], ['var(--ghost)', 46], ['var(--b2)', 14], ['var(--y)', 12]]],
      [1, '6.4k', '$0.03', [['var(--ghost)', 14], ['var(--p)', 34], ['var(--ghost)', 38]]],
      [2, '8.9k', '$0.05', [['var(--ghost)', 14], ['var(--b2)', 32], ['var(--ghost)', 22], ['var(--b2)', 18]]],
      [3, '6.4k', '$0.04', [['var(--ghost)', 38], ['var(--g)', 20], ['var(--ghost)', 16], ['var(--g)', 16]]],
    ];
    return (
      <div className="ledger-wrap">
        <div className="kpi-group">
          <div className="kpi-tag">快</div>
          <div className="kpi-items">
            <div><span>总用时</span><b>{DEMO_TIMES[demoStep]}</b></div>
            <div><span>并行加速</span><b className="y">{demoStep >= 2 ? '2.1x' : '1.0x'}</b></div>
            <div><span>峰值并发</span><b>{demoStep >= 2 ? '3' : '1'}</b></div>
            <div><span>参与成员</span><b>{demoStep >= 1 ? '4' : '1'}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">准</div>
          <div className="kpi-items">
            <div><span>模型请求</span><b>{String(demoStep * 4 + 2)}</b></div>
            <div><span>改动文件</span><b>{demoStep >= 2 ? '3' : '0'}</b></div>
            <div><span>返工</span><b className={demoStep >= 3 ? 'o' : ''}>{demoStep >= 3 ? '1' : '0'}</b></div>
            <div><span>测试通过</span><b className={demoStep === 5 ? 'g' : ''}>{demoStep === 5 ? '12 / 12' : '待验收'}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">省</div>
          <div className="kpi-items">
            <div><span>Token</span><b>{DEMO_TOKENS[demoStep]}</b></div>
            <div><span>缓存命中</span><b className="g">64%</b></div>
            <div><span>估算费用</span><b className="y">≈ $0.16</b></div>
          </div>
        </div>
        <div className="lane-card">
          <div className="d mono" style={{ fontSize: 12, marginBottom: 8 }}>按成员活动泳道</div>
          {lanes.slice(0, demoStep >= 1 ? 4 : 1).map(([id, tok, cost, segs]) => {
            const m = DEMO_CREW[id]!;
            return (
              <div className="lane-row" key={id}>
                <span><Avatar face={m.face} cls={m.cls} sm /></span>
                <span className="lane-name">{m.name}</span>
                <div className="lane-bar">
                  {segs.map(([color, width], idx) => (
                    <span key={idx} className="lane-seg" style={{ width: `${width}%`, background: color }} />
                  ))}
                </div>
                <span style={{ textAlign: 'right' }}>{tok}</span>
                <span className="d" style={{ textAlign: 'right' }}>{cost}</span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // Live mode
  const rId = rootId(view);
  const elapsedMs =
    view.status === 'idle'
      ? 0
      : view.status === 'running'
        ? Math.max(0, nowMs - view.startedAt)
        : Math.max(0, (view.lastAt || nowMs) - view.startedAt);
  const spanTotalMs = Math.max(elapsedMs, 1000);
  const speedup = elapsedMs > 500 && view.modelMs > 0 ? Math.max(1, view.modelMs / elapsedMs) : 1;
  const reqs = totalModelRequests(view);
  const rework = totalReworkOrRetries(view);
  const tokTotal = totalViewTokens(view);
  const cacheHit = fmtCacheHit(view);
  const rates = getTeamThroughput(view, nowMs);

  const gateText = !view.gate
    ? '未设门禁'
    : view.gate.status === 'passed'
      ? '✓ 已通过'
      : view.gate.status === 'rejected'
        ? `✗ 驳回 (${view.gate.failures.length})`
        : '待验收';

  const gateCls = !view.gate
    ? 'd'
    : view.gate.status === 'passed'
      ? 'g'
      : view.gate.status === 'rejected'
        ? 'r'
        : 'y';

  return (
    <div className="ledger-wrap">
      <div className="kpi-group">
        <div className="kpi-tag">快</div>
        <div className="kpi-items">
          <div><span>总用时</span><b>{fmtElapsed(elapsedMs)}</b></div>
          <div><span>并行加速</span><b className="y">{speedup.toFixed(1)}x</b></div>
          <div><span>峰值并发</span><b>{Math.max(view.peakConcurrent, view.order.length > 0 ? 1 : 0)}</b></div>
          <div><span>参与成员</span><b>{view.order.length}</b></div>
          <div title={TEAM_REALTIME_TPS_HINT}><span>团队实时</span><b className="mu">{fmtTps(rates.realtimeTps, true)}</b></div>
          <div title={TEAM_AVERAGE_TPS_HINT}><span>团队平均</span><b className="mu">{fmtTps(rates.averageTps)}</b></div>
        </div>
      </div>

      <div className="kpi-group">
        <div className="kpi-tag">准</div>
        <div className="kpi-items">
          <div><span>模型请求</span><b>{reqs}</b></div>
          <div title="当前 Git 工作区的变更，可能包含已有修改"><span>Git 变更文件</span><b>{touchedFiles.filter(file => file.gitChanged !== false).length}</b></div>
          <div><span>重试/冲突</span><b className={rework > 0 ? 'o' : ''}>{rework}</b></div>
          <div><span>验收门禁</span><b className={gateCls}>{gateText}</b></div>
        </div>
      </div>

      <div className="kpi-group">
        <div className="kpi-tag">省</div>
        <div className="kpi-items">
          <div><span>Token</span><b>{fmtTokens(tokTotal)}</b></div>
          <div><span>缓存命中 (近/累)</span><b className={cacheHit !== '-' ? 'g' : 'd'}>{cacheHit}</b></div>
          <div><span>估算费用</span><b className="y">{fmtRunCost(view)}</b></div>
          {view.budget.max && view.budget.max > 0 ? (
            <div>
              <span>预算消耗</span>
              <b className={view.budget.exhausted ? 'r' : view.budget.warned ? 'o' : ''}>
                {Math.min(100, Math.round((view.budget.used / view.budget.max) * 100))}%
              </b>
            </div>
          ) : null}
        </div>
      </div>

      <div className="lane-card">
        <div className="d mono" style={{ fontSize: 12, marginBottom: 8 }}>按成员活动泳道</div>
        {view.order.length === 0 ? (
          <div className="d mono" style={{ fontSize: 12 }}>尚未开始运行，发送目标后将实时绘制各成员并行泳道。</div>
        ) : (
          view.order.map((id) => {
            const m = view.members[id];
            if (!m) return null;
            const isRoot = id === rId;
            const vis = resolveMemberVisual(view, m, isRoot);
            const wakeSpans = m.spans.filter((s) => s.kind === 'wake' || s.kind === 'model');
            const activeStart = view.activeWakes[id];
            return (
              <div className="lane-row" key={id}>
                <span><Avatar face={vis.face} cls={vis.cls} sm dim={vis.dimmed} /></span>
                <span className="lane-name" title={m.name}>{actorLabel(view, id)}</span>
                <div className="lane-bar">
                  {wakeSpans.map((seg, idx) => {
                    const leftPct = Math.max(0, Math.min(99, (seg.startMs / spanTotalMs) * 100));
                    const widthPct = Math.max(1.2, Math.min(100 - leftPct, ((seg.endMs - seg.startMs) / spanTotalMs) * 100));
                    return (
                      <span
                        key={idx}
                        className="lane-abs-seg"
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          background: seg.failed ? 'var(--r)' : vis.color,
                          opacity: seg.kind === 'model' ? 1 : 0.45,
                        }}
                        title={`${seg.label} (${Math.round(seg.endMs - seg.startMs)}ms)`}
                      />
                    );
                  })}
                  {activeStart !== undefined && (
                    <span
                      className="lane-abs-seg"
                      style={{
                        left: `${Math.max(0, Math.min(98, (activeStart / spanTotalMs) * 100))}%`,
                        width: `${Math.max(2, ((elapsedMs - activeStart) / spanTotalMs) * 100)}%`,
                        background: vis.color,
                      }}
                    />
                  )}
                </div>
                <span style={{ textAlign: 'right' }}>{fmtTokens(m.usage.total)}</span>
                <span className="d" style={{ textAlign: 'right' }}>{fmtMemberCost(view, m)}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
