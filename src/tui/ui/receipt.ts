import type { RunView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { actorName, allTouchedFiles, fmtCost, fmtDur, fmtSec } from './format.js';

export function renderExitReceipt(
  v: RunView,
  skin: UiSkin,
  st: Styler,
  options: { sourceLabel: string; hosted?: boolean },
): string {
  const lines: string[] = [];
  const g = skin.glyphs;
  const wallMs = Math.max(1, v.lastAt - v.startedAt);
  const speedup = v.modelMs > 0 ? (v.modelMs / wallMs).toFixed(2) + 'x' : '1.00x';
  const members = Object.values(v.members);
  const totalIn = members.reduce((s, m) => s + m.usage.input, 0);
  const totalCached = members.reduce((s, m) => s + m.usage.cached, 0);
  const totalTok = members.reduce((s, m) => s + m.usage.total, 0);
  const hitPct = totalIn > 0 ? Math.round((totalCached / totalIn) * 100) + '%' : '—';
  const reqs = members.reduce((s, m) => s + m.requests, 0);
  const tools = members.reduce((s, m) => s + m.tools, 0);

  const statusTag = v.status === 'completed'
    ? st.bold(g.runStatus.completed, 'done')
    : v.status === 'waiting'
      ? st.bold(g.runStatus.waiting, 'waiting')
      : st.bold(g.runStatus.stopped, 'error');

  lines.push('');
  lines.push(`${st.bold(`${g.brandIcon} ClawMinions`, 'brand')} · ${statusTag}${v.goal ? ` · ${st.muted(v.goal)}` : ''}`);

  if (v.deliveryOutput) {
    const by = v.deliveryActorId ? ` (由 ${actorName(v, v.deliveryActorId, skin)} 终审交付)` : '';
    lines.push(st.dim(`── 交付正文${by} ──────────────────────────────────────`));
    lines.push(v.deliveryOutput.trim());
  } else if (v.status === 'waiting' && v.question) {
    lines.push(st.fg('waiting', `── 等待甲方拍板 (${actorName(v, v.question.actorId, skin)}) ──`));
    lines.push(v.question.text.trim());
  } else if (v.stopReason) {
    lines.push(st.fg('error', `停止原因: ${v.stopReason}`));
  }

  const touched = allTouchedFiles(v);
  if (touched.length > 0) {
    lines.push(st.dim(`── 改动文件 (${touched.length}) ──────────────────────────────────────`));
    for (const f of touched.slice(0, 12)) {
      lines.push(`  ${st.fg('done', g.seals.writable)} ${f.path} ${st.dim(`← ${f.owners.map(id => actorName(v, id, skin)).join(', ')}`)}`);
    }
    if (touched.length > 12) lines.push(st.dim(`  … 其余 ${touched.length - 12} 个文件见运行账本`));
  }

  // When hosted inside src/cli/index.ts, the CLI `finally` block prints Summary/Log/State immediately below.
  if (!options.hosted) {
    lines.push(st.dim('── 快 · 准 · 省 账单 ──────────────────────────────────'));
    lines.push(
      `  耗时 ${st.bold(fmtDur(wallMs))} (模型 ${fmtSec(v.modelMs)}, 加速 ${st.fg('working', speedup)})` +
      ` │ ${members.length} 成员 · ${reqs} 请求 · ${tools} 工具` +
      ` │ ${totalTok.toLocaleString('en-US')} tok (缓存 ${st.fg('done', hitPct)})` +
      ` │ ${st.bold(fmtCost(v.cost))}${v.savedCacheCost > 0 ? st.fg('done', ` (省 ${fmtCost(v.savedCacheCost)})`) : ''}`,
    );
    if (options.sourceLabel !== 'mock') {
      const target = v.runId ?? 'latest';
      if (v.status === 'waiting') {
        lines.push(st.fg('waiting', `  续答恢复: clawminions resume "${options.sourceLabel}" "你的答复"`));
      } else if (v.status === 'completed') {
        lines.push(st.dim(`  热队追单: clawminions resume ${target} "下一轮修改需求"`));
      }
      lines.push(st.dim(`  甘特报告: clawminions trace ${target} --html report.html`));
    }
    lines.push('');
  }

  return lines.join('\n') + '\n';
}
