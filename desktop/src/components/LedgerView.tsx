import React from 'react';
import { type RunView, type SpanView, getTeamThroughput, rootId } from '@claw-view';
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
  memberStatusText,
  TEAM_AVERAGE_TPS_HINT,
  TEAM_REALTIME_TPS_HINT,
  totalModelRequests,
  totalReworkOrRetries,
  totalViewTokens,
  uiTerm,
  type TouchedFileEntry,
} from '../lib/format';
import { DEMO_CREW, DEMO_TIMES, DEMO_TOKENS } from '../lib/demoData';
import { useClock } from '../hooks/useClock';
import { useUserPreferences } from '../lib/preferences';
import type { AppMode } from '../types/bridge';

export interface LedgerViewProps {
  mode: AppMode;
  view: RunView;
  touchedFiles: TouchedFileEntry[];
  demoStep: number;
  active: boolean;
  onSelectMemberRoom?: (memberId: string) => void;
}

function formatSpanDuration(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe}ms`;
  return `${(safe / 1000).toFixed(1)}s`;
}

function buildSpanTooltip(seg: SpanView, en: boolean): string {
  const stage =
    seg.kind === 'model'
      ? (en ? 'Model reasoning' : '模型思考/生成')
      : seg.kind === 'tool'
        ? (en ? 'Tool execution' : '工具执行')
        : (en ? 'Wake cycle' : '唤醒执行');
  const label = seg.label ? ` · ${seg.label}` : '';
  const dur = formatSpanDuration(seg.endMs - seg.startMs);
  const start = fmtElapsed(seg.startMs);
  const failTag = seg.failed ? (en ? ' · FAILED' : ' · 异常') : '';
  return en
    ? `${stage}${label} · ${dur} · Start +${start}${failTag}`
    : `${stage}${label} · 耗时 ${dur} · 起始 +${start}${failTag}`;
}

export function LedgerView({
  mode,
  view,
  touchedFiles,
  demoStep,
  active,
  onSelectMemberRoom,
}: LedgerViewProps) {
  const nowMs = useClock(active);
  const { preferences } = useUserPreferences();
  const en = preferences.language === 'en';
  const rootRoleLabel = uiTerm('root');

  if (mode === 'demo') {
    const lanes: Array<[number, string, string, Array<[string, number, string]>]> = [
      [
        0,
        '2.1k',
        '$0.04',
        [
          ['var(--y)', 16, '模型思考 · 任务拆解与分工 · 耗时 14.0s · 起始 +00:00'],
          ['var(--ghost)', 46, '0 tok 休眠待命 · 等待子团队执行'],
          ['var(--b2)', 14, '工具调用 · org.ask_user 窄屏澄清 · 耗时 11.0s · 起始 +01:18'],
          ['var(--y)', 12, '模型思考 · 汇总验收交付 · 耗时 9.0s · 起始 +01:55'],
        ],
      ],
      [
        1,
        '6.4k',
        '$0.03',
        [
          ['var(--ghost)', 14, '待唤醒 · 起始 +00:00'],
          ['var(--p)', 34, '模型思考/写入 · tokens.css 与 ThemeToggle.tsx · 耗时 34.0s · 起始 +00:14'],
          ['var(--ghost)', 38, '已完成 · 0 tok 休眠'],
        ],
      ],
      [
        2,
        '8.9k',
        '$0.05',
        [
          ['var(--ghost)', 14, '待唤醒 · 起始 +00:00'],
          ['var(--b2)', 32, '模型思考/编辑 · Nav.tsx 首版接入 · 耗时 45.0s · 起始 +00:15'],
          ['var(--ghost)', 22, '休眠等待澄清决策'],
          ['var(--b2)', 18, '工具编辑 · Nav.tsx 窄屏断点更新 · 耗时 14.0s · 起始 +01:29'],
        ],
      ],
      [
        3,
        '6.4k',
        '$0.04',
        [
          ['var(--ghost)', 38, '等待首版就绪 · 0 tok'],
          ['var(--g)', 20, '工具执行 · 320px 视口检查 · 耗时 16.0s · 起始 +01:02'],
          ['var(--ghost)', 16, '等待导航修复'],
          ['var(--g)', 16, '工具执行 · npm test (12/12 通过) · 耗时 15.0s · 起始 +01:46'],
        ],
      ],
    ];
    return (
      <div className="ledger-wrap">
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Fast' : '快'}</div>
          <div className="kpi-items">
            <div><span>{en ? 'Elapsed' : '总用时'}</span><b>{DEMO_TIMES[demoStep]}</b></div>
            <div><span>{en ? 'Speedup' : '并行加速'}</span><b className="y">{demoStep >= 2 ? '2.1x' : '1.0x'}</b></div>
            <div><span>{en ? 'Peak Conc.' : '峰值并发'}</span><b>{demoStep >= 2 ? '3' : '1'}</b></div>
            <div><span>{en ? 'Members' : '参与成员'}</span><b>{demoStep >= 1 ? '4' : '1'}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Exact' : '准'}</div>
          <div className="kpi-items">
            <div><span>{en ? 'Requests' : '模型请求'}</span><b>{String(demoStep * 4 + 2)}</b></div>
            <div><span>{en ? 'Files' : '改动文件'}</span><b>{demoStep >= 2 ? '3' : '0'}</b></div>
            <div><span>{en ? 'Rework' : '返工'}</span><b className={demoStep >= 3 ? 'o' : ''}>{demoStep >= 3 ? '1' : '0'}</b></div>
            <div><span>{en ? 'Tests' : '测试通过'}</span><b className={demoStep === 5 ? 'g' : ''}>{demoStep === 5 ? '12 / 12' : (en ? 'Pending' : '待验收')}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Lean' : '省'}</div>
          <div className="kpi-items">
            <div><span>Token</span><b>{DEMO_TOKENS[demoStep]}</b></div>
            <div><span>{en ? 'Cache Hit' : '缓存命中'}</span><b className="g">64%</b></div>
            <div><span>{en ? 'Est. Cost' : '估算费用'}</span><b className="y">≈ $0.16</b></div>
          </div>
        </div>
        <div className="lane-card">
          <div className="d mono" style={{ fontSize: 12, marginBottom: 8 }}>
            {en ? 'Activity Swimlanes by Member' : '按成员活动泳道'}
          </div>
          {lanes.slice(0, demoStep >= 1 ? 4 : 1).map(([id, tok, cost, segs]) => {
            const m = DEMO_CREW[id]!;
            const displayName = m.root ? rootRoleLabel : m.name;
            const roomTarget = m.root ? 'dm' : `m${m.id}`;
            const clickable = Boolean(onSelectMemberRoom);
            return (
              <div
                className={`lane-row ${clickable ? 'is-clickable' : ''}`}
                key={id}
                role={clickable ? 'button' : undefined}
                tabIndex={clickable ? 0 : undefined}
                onClick={clickable ? () => onSelectMemberRoom?.(roomTarget) : undefined}
                onKeyDown={
                  clickable
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectMemberRoom?.(roomTarget);
                        }
                      }
                    : undefined
                }
                data-tip={clickable ? (en ? `Open ${displayName} conversation` : `点击直达 ${displayName} 对话`) : undefined}
              >
                <span><Avatar face={m.face} cls={m.cls} sm /></span>
                <span className="lane-name">{displayName}</span>
                <div className="lane-bar">
                  {segs.map(([color, width, tip], idx) => (
                    <span
                      key={idx}
                      className="lane-seg"
                      style={{ width: `${width}%`, background: color }}
                      data-tip={tip}
                      title={tip}
                    />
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
    ? (en ? 'No gate' : '未设门禁')
    : view.gate.status === 'passed'
      ? (en ? '✓ Passed' : '✓ 已通过')
      : view.gate.status === 'rejected'
        ? (en ? `✗ Rejected (${view.gate.failures.length})` : `✗ 驳回 (${view.gate.failures.length})`)
        : (en ? 'Armed' : '待验收');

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
        <div className="kpi-tag">{en ? 'Fast' : '快'}</div>
        <div className="kpi-items">
          <div><span>{en ? 'Elapsed' : '总用时'}</span><b>{fmtElapsed(elapsedMs)}</b></div>
          <div><span>{en ? 'Speedup' : '并行加速'}</span><b className="y">{speedup.toFixed(1)}x</b></div>
          <div><span>{en ? 'Peak Conc.' : '峰值并发'}</span><b>{Math.max(view.peakConcurrent, view.order.length > 0 ? 1 : 0)}</b></div>
          <div><span>{en ? 'Members' : '参与成员'}</span><b>{view.order.length}</b></div>
          <div data-tip={TEAM_REALTIME_TPS_HINT} title={TEAM_REALTIME_TPS_HINT}>
            <span>{en ? 'Live TPS' : '团队实时'}</span>
            <b className="mu">{fmtTps(rates.realtimeTps, true)}</b>
          </div>
          <div data-tip={TEAM_AVERAGE_TPS_HINT} title={TEAM_AVERAGE_TPS_HINT}>
            <span>{en ? 'Avg TPS' : '团队平均'}</span>
            <b className="mu">{fmtTps(rates.averageTps)}</b>
          </div>
        </div>
      </div>

      <div className="kpi-group">
        <div className="kpi-tag">{en ? 'Exact' : '准'}</div>
        <div className="kpi-items">
          <div><span>{en ? 'Requests' : '模型请求'}</span><b>{reqs}</b></div>
          <div
            data-tip={en ? 'Current Git workspace changes (may include prior edits)' : '当前 Git 工作区的变更，可能包含已有修改'}
            title={en ? 'Current Git workspace changes' : '当前 Git 工作区的变更，可能包含已有修改'}
          >
            <span>{en ? 'Git Changed' : 'Git 变更文件'}</span>
            <b>{touchedFiles.filter((file) => file.gitChanged !== false).length}</b>
          </div>
          <div><span>{en ? 'Retries/CAS' : '重试/冲突'}</span><b className={rework > 0 ? 'o' : ''}>{rework}</b></div>
          <div><span>{en ? 'Gate' : '验收门禁'}</span><b className={gateCls}>{gateText}</b></div>
        </div>
      </div>

      <div className="kpi-group">
        <div className="kpi-tag">{en ? 'Lean' : '省'}</div>
        <div className="kpi-items">
          <div><span>Token</span><b>{fmtTokens(tokTotal)}</b></div>
          <div><span>{en ? 'Cache Hit (last/all)' : '缓存命中 (近/累)'}</span><b className={cacheHit !== '-' ? 'g' : 'd'}>{cacheHit}</b></div>
          <div><span>{en ? 'Est. Cost' : '估算费用'}</span><b className="y">{fmtRunCost(view)}</b></div>
          {view.budget.max && view.budget.max > 0 ? (
            <div>
              <span>{en ? 'Budget' : '预算消耗'}</span>
              <b className={view.budget.exhausted ? 'r' : view.budget.warned ? 'o' : ''}>
                {Math.min(100, Math.round((view.budget.used / view.budget.max) * 100))}%
              </b>
            </div>
          ) : null}
        </div>
      </div>

      <div className="lane-card">
        <div className="d mono" style={{ fontSize: 12, marginBottom: 8 }}>
          {en ? 'Activity Swimlanes by Member' : '按成员活动泳道'}
        </div>
        {view.order.length === 0 ? (
          <div className="d mono" style={{ fontSize: 12 }}>
            {en
              ? 'No active run yet. Submit a goal to draw live member swimlanes.'
              : '尚未开始运行，发送目标后将实时绘制各成员并行泳道。'}
          </div>
        ) : (
          view.order.map((id) => {
            const m = view.members[id];
            if (!m) return null;
            const isRoot = id === rId;
            const vis = resolveMemberVisual(view, m, isRoot);
            const timelineSpans = m.spans.filter(
              (s) => s.kind === 'wake' || s.kind === 'model' || s.kind === 'tool',
            );
            const activeStart = view.activeWakes[id];
            const label = actorLabel(view, id);
            const statusSummary = memberStatusText(view, m);
            const clickable = Boolean(onSelectMemberRoom);
            const rowTip = clickable
              ? (en ? `${label} · ${statusSummary} (Click to open chat)` : `${label} · ${statusSummary}（点击直达对话）`)
              : `${label} · ${statusSummary}`;
            const activeTip =
              activeStart !== undefined
                ? (en
                    ? `Active wake · ${formatSpanDuration(elapsedMs - activeStart)} · Start +${fmtElapsed(activeStart)}`
                    : `当前活跃中 · 耗时 ${formatSpanDuration(elapsedMs - activeStart)} · 起始 +${fmtElapsed(activeStart)}`)
                : '';

            return (
              <div
                className={`lane-row ${clickable ? 'is-clickable' : ''}`}
                key={id}
                role={clickable ? 'button' : undefined}
                tabIndex={clickable ? 0 : undefined}
                onClick={clickable ? () => onSelectMemberRoom?.(id) : undefined}
                onKeyDown={
                  clickable
                    ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          onSelectMemberRoom?.(id);
                        }
                      }
                    : undefined
                }
              >
                <span><Avatar face={vis.face} cls={vis.cls} sm dim={vis.dimmed} /></span>
                <span className="lane-name" data-tip={rowTip} title={m.name}>
                  {label}
                </span>
                <div className="lane-bar">
                  {timelineSpans.map((seg, idx) => {
                    const leftPct = Math.max(0, Math.min(99, (seg.startMs / spanTotalMs) * 100));
                    const widthPct = Math.max(1.2, Math.min(100 - leftPct, ((seg.endMs - seg.startMs) / spanTotalMs) * 100));
                    const tip = buildSpanTooltip(seg, en);
                    const opacity = seg.kind === 'model' ? 1 : seg.kind === 'tool' ? 0.78 : 0.35;
                    return (
                      <span
                        key={idx}
                        className={`lane-abs-seg is-${seg.kind}`}
                        style={{
                          left: `${leftPct}%`,
                          width: `${widthPct}%`,
                          background: seg.failed ? 'var(--r)' : seg.kind === 'tool' ? 'var(--b2)' : vis.color,
                          opacity,
                        }}
                        data-tip={tip}
                        title={tip}
                      />
                    );
                  })}
                  {activeStart !== undefined && (
                    <span
                      className="lane-abs-seg is-active"
                      style={{
                        left: `${Math.max(0, Math.min(98, (activeStart / spanTotalMs) * 100))}%`,
                        width: `${Math.max(2, ((elapsedMs - activeStart) / spanTotalMs) * 100)}%`,
                        background: vis.color,
                      }}
                      data-tip={activeTip}
                      title={activeTip}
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
