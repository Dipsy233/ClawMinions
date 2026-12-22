import { isRunCacheSavedKnown, isRunCostKnown, type RunView } from '../../shared/view/index.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { actorName, askerNames, allTouchedFiles, fmtCacheHitPair, fmtCost, fmtDur, fmtSec, t } from './format.js';
import { runStatusText } from './top-bar.js';
import { formatAttachmentChipsLine } from './attachments.js';

export function renderExitReceipt(
  v: RunView,
  skin: UiSkin,
  st: Styler,
  options: { sourceLabel: string; hosted?: boolean; compact?: boolean },
): string {
  const lines: string[] = [];
  const g = skin.glyphs;
  const wallMs = Math.max(1, v.lastAt - v.startedAt);
  const speedup = v.modelMs > 0 ? (v.modelMs / wallMs).toFixed(2) + 'x' : '1.00x';
  const members = Object.values(v.members);
  const totalIn = members.reduce((s, m) => s + m.usage.input, 0);
  const totalCached = members.reduce((s, m) => s + m.usage.cached, 0);
  const totalTok = members.reduce((s, m) => s + m.usage.total, 0);
  const cacheReported = members.some(m => m.usage.cacheReported);
  const hitPct = fmtCacheHitPair(
    cacheReported,
    totalIn,
    totalCached,
    v.lastCacheHit?.input ?? 0,
    v.lastCacheHit?.cached ?? 0,
  );
  const costKnown = isRunCostKnown(v);
  const savedKnown = isRunCacheSavedKnown(v);
  const reqs = members.reduce((s, m) => s + m.requests, 0);
  const tools = members.reduce((s, m) => s + m.tools, 0);

  const statusTag = runStatusText(v, skin, st);

  lines.push('');
  // Inline layout already includes the conversation in the scrollback.
  if (!options.compact) {
    lines.push(`${st.bold(`${g.brandIcon} ClawMinions`, 'brand')} · ${statusTag}${v.goal ? ` · ${st.muted(v.goal)}` : ''}`);
    for (const item of v.items) {
      if (item.kind !== 'msg' || item.to !== 'user') continue;
      const by = item.from ? ` · ${actorName(v, item.from, skin)}` : '';
      lines.push(st.dim(`${t(skin, 'rc.message', { by })}──────────────────────────────`));
      lines.push(item.text.trim());
      if (item.attachments?.length) lines.push(formatAttachmentChipsLine(item.attachments));
    }
    if (v.status === 'waiting' && v.question) {
      lines.push(st.fg('waiting', t(skin, 'rc.waiting', { who: askerNames(v, skin) })));
      lines.push(v.question.text.trim());
    } else if (v.status === 'stopped' && v.stopReason) {
      lines.push(st.fg('error', t(skin, 'rc.stop', { r: v.stopReason })));
    }
  }

  const touched = allTouchedFiles(v);
  if (touched.length > 0 && !options.compact) {
    lines.push(st.dim(`${t(skin, 'rc.files', { n: touched.length })}──────────────────────────────`));
    for (const f of touched.slice(0, 12)) {
      lines.push(`  ${st.fg('done', g.seals.writable)} ${f.path} ${st.dim(`← ${f.owners.map(id => actorName(v, id, skin)).join(', ')}`)}`);
    }
    if (touched.length > 12) lines.push(st.dim(`  ${t(skin, 'rc.moreFiles', { n: touched.length - 12 })}`));
  }

  // When hosted inside src/cli/index.ts, the CLI `finally` block prints Summary/Log/State immediately below.
  if (!options.hosted) {
    lines.push(st.dim(`${t(skin, 'rc.bill')}──────────────────────────────────`));
    const costPart = costKnown ? st.bold(fmtCost(v.cost)) : st.dim('-');
    const savedPart = savedKnown && v.savedCacheCost > 0
      ? st.fg('done', t(skin, 'rc.saved', { c: fmtCost(v.savedCacheCost) }))
      : '';
    lines.push(
      `  ${t(skin, 'rc.time', { t: st.bold(fmtDur(wallMs)), m: fmtSec(v.modelMs), p: st.fg('working', speedup) })}` +
      ` │ ${t(skin, 'rc.crew', { n: members.length, r: reqs, tools })}` +
      ` │ ${t(skin, 'rc.tok', { tok: totalTok.toLocaleString('en-US'), h: hitPct !== '-' ? st.fg('done', hitPct) : st.dim('-') })}` +
      ` │ ${costPart}${savedPart}`,
    );
    if (options.sourceLabel !== 'mock') {
      const target = v.runId ?? 'latest';
      if (v.status === 'waiting') {
        lines.push(st.fg('waiting', `  ${t(skin, 'rc.resumeWait', { cmd: `clawminions resume "${options.sourceLabel}" ${t(skin, 'rc.answerPh')}` })}`));
      } else if (v.status === 'completed') {
        lines.push(st.dim(`  ${t(skin, 'rc.again', { cmd: `clawminions resume ${target} ${t(skin, 'rc.nextPh')}` })}`));
      }
      lines.push(st.dim(`  ${t(skin, 'rc.report', { cmd: `clawminions trace ${target} --html report.html` })}`));
    }
    lines.push('');
  }

  return lines.join('\n') + '\n';
}
