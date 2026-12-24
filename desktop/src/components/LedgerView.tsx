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
  uiTerm,
  type TouchedFileEntry,
} from '../lib/format';
import {
  DEMO_FILES,
  demoCrew,
  demoMemberUsage,
  demoTestCount,
  demoTime,
  demoTokens,
  demoPassAt,
  hasDemoTeam,
  type DemoMoment,
} from '../lib/demoData';
import { useClock } from '../hooks/useClock';
import { useUserPreferences } from '../lib/preferences';
import type { AppMode } from '../types/bridge';

export interface LedgerViewProps {
  mode: AppMode;
  view: RunView;
  touchedFiles: TouchedFileEntry[];
  demoMoment: DemoMoment;
  active: boolean;
}

interface MemberUsage {
  id: string;
  name: string;
  face: string;
  cls: string;
  dim?: boolean;
  workMs: number;
  tokens: string;
  cost: string;
}

/** Per-member totals; the timing itself is on the tracks above. */
function MemberTable({ rows, en }: { rows: MemberUsage[]; en: boolean }) {
  return (
    <table className="ledger-members">
      <thead>
        <tr>
          <th scope="col">{en ? 'Member' : '成员'}</th>
          <th scope="col">{en ? 'Worked' : '工作时长'}</th>
          <th scope="col">Token</th>
          <th scope="col">{en ? 'Cost' : '费用'}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            <th scope="row"><Avatar face={row.face} cls={row.cls} size="xs" dim={row.dim} />{row.name}</th>
            <td>{fmtElapsed(row.workMs)}</td>
            <td>{row.tokens}</td>
            <td>{row.cost}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function LedgerView({
  mode,
  view,
  touchedFiles,
  demoMoment,
  active,
}: LedgerViewProps) {
  const nowMs = useClock(active);
  const { preferences } = useUserPreferences();
  const en = preferences.language === 'en';

  if (mode === 'demo') {
    const { clock, choice } = demoMoment;
    const team = hasDemoTeam(demoMoment);
    const parallel = clock >= 62;
    const passed = clock >= demoPassAt(choice);
    return (
      <div className="ledger-wrap">
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Fast' : '快'}</div>
          <div className="kpi-items">
            <div><span>{en ? 'Elapsed' : '总用时'}</span><b>{demoTime(clock)}</b></div>
            <div><span>{en ? 'Speedup' : '并行加速'}</span><b>{parallel ? '2.1x' : '1.0x'}</b></div>
            <div><span>{en ? 'Peak Conc.' : '峰值并发'}</span><b>{team ? '3' : '1'}</b></div>
            <div><span>{en ? 'Members' : '参与成员'}</span><b>{demoCrew(demoMoment).length}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Exact' : '准'}</div>
          <div className="kpi-items">
            <div><span>{en ? 'Requests' : '模型请求'}</span><b>{2 + Math.floor(clock / 6)}</b></div>
            <div><span>{en ? 'Files' : '改动文件'}</span><b>{DEMO_FILES.filter((file) => file.writtenAt <= clock).length}</b></div>
            <div><span>{en ? 'Rework' : '返工'}</span><b className={clock >= 78 ? 'o' : ''}>{clock >= 78 ? '1' : '0'}</b></div>
            <div><span>{en ? 'Tests' : '测试通过'}</span><b className={passed ? 'g' : ''}>{passed ? `${demoTestCount(choice)} / ${demoTestCount(choice)}` : (en ? 'Pending' : '待验收')}</b></div>
          </div>
        </div>
        <div className="kpi-group">
          <div className="kpi-tag">{en ? 'Lean' : '省'}</div>
          <div className="kpi-items">
            <div><span>Token</span><b>{demoTokens(demoMoment)}</b></div>
            <div><span>{en ? 'Cache Hit' : '缓存命中'}</span><b className="g">64%</b></div>
            <div><span>{en ? 'Est. Cost' : '估算费用'}</span><b>≈ $0.16</b></div>
          </div>
        </div>
        <MemberTable en={en} rows={demoCrew(demoMoment).map((m) => ({
          id: String(m.id), name: m.root ? uiTerm('root') : m.name, face: m.face, cls: m.cls, ...demoMemberUsage(m.id, demoMoment),
        }))} />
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
          <div><span>{en ? 'Speedup' : '并行加速'}</span><b>{speedup.toFixed(1)}x</b></div>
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
          <div><span>{en ? 'Est. Cost' : '估算费用'}</span><b>{fmtRunCost(view)}</b></div>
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

      {view.order.length > 0 && (
        <MemberTable en={en} rows={view.order.flatMap((id) => {
          const member = view.members[id];
          if (!member) return [];
          const visual = resolveMemberVisual(view, member, id === rId);
          return [{
            id, name: actorLabel(view, id), face: visual.face, cls: visual.cls, dim: visual.dimmed,
            workMs: member.modelMs + member.toolMs, tokens: fmtTokens(member.usage.total), cost: fmtMemberCost(view, member),
          }];
        })} />
      )}
    </div>
  );
}
