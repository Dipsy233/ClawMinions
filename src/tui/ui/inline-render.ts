import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { workspaceStyleTipFile } from '../../shared/workspace-paths.js';
import type { PluginSlashCommand } from '../../host/index.js';
import type { RunSource } from '../source/types.js';
import { getTeamThroughput, rootId, type ConvItem, type RunView } from '../../shared/view/index.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { LineEditor } from '../term/keys.js';
import { truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import { actorName, askerNames, fmtCacheHitPair, fmtTps, itemText, renderAvatar, renderSquadStrip, t } from './format.js';
import { brandGlyph, runMeters, runStatusText, shortenPath } from './top-bar.js';
import { renderMarkdownLines } from './markdown.js';
import { SLASH_COMMANDS, buildSuggestions, defaultSelection, type SuggestionContext } from './inline-suggestions.js';
import { formatAttachmentChipsLine, type AttachmentLike } from './attachments.js';

/** Acts are noisy in a scrollback; the live status line & squad strip show what everyone is doing instead. */
export const inlineVisible = (it: ConvItem): boolean => it.kind !== 'act' && it.kind !== 'think' && it.kind !== 'private' && it.kind !== 'deliver';

export const isBlock = ({ kind, to }: ConvItem) => kind === 'user' || kind === 'ask' || kind === 'notify' || (kind === 'msg' && to === 'user');

/** Scrollback lines for one conversation item (pure; used by the live app, `--dump inline` and tests). */
export function renderInlineItem(it: ConvItem, v: RunView, skin: UiSkin, st: Styler, width: number): string[] {
  const w = Math.max(20, width - 1);
  const who = actorName(v, it.from, skin);
  const sender = it.from ? v.members[it.from] : undefined;
  const av = renderAvatar(sender, v, skin, st);
  const text = itemText(v, skin, it);
  const chipsLine = it.attachments?.length ? formatAttachmentChipsLine(it.attachments) : '';
  const body = (role: 'waiting' | 'done' | 'brand' | 'text') => {
    const bar = role === 'text' ? st.dim('┃ ') : st.fg(role, '┃ ');
    const mdLines = text.trim() ? renderMarkdownLines(text, w - 4, st, role).map(l => `  ${bar}${l}`) : [];
    const attLines = chipsLine
      ? wrapAnsi(chipsLine, Math.max(8, w - 4)).map(l => `  ${bar}${st.fg('brand', l)}`)
      : [];
    return [...mdLines, ...attLines];
  };

  switch (it.kind) {
    case 'user': {
      const rId = rootId(v);
      const to = it.to && it.to !== rId ? ` ${skin.glyphs.arrowRight} ${actorName(v, it.to, skin)}` : '';
      const label = `${t(skin, 'role.you')}${to} ${skin.glyphs.prompt} `;
      const pad = ' '.repeat(visWidth(label));
      const lines = text.split('\n').flatMap(seg => wrapAnsi(seg || ' ', Math.max(8, w - visWidth(label))));
      const rendered = lines.map((l, i) => (i === 0 ? `${st.bold(label, 'userText')}${st.fg('userText', l)}` : `${pad}${st.fg('userText', l)}`));
      if (chipsLine) {
        for (const cl of wrapAnsi(chipsLine, Math.max(8, w - visWidth(label)))) {
          rendered.push(`${pad}${st.fg('brand', cl)}`);
        }
      }
      return rendered;
    }
    case 'ask':
      return [`${av}${st.bold(who, 'waiting')} ${st.dim(t(skin, 'chat.ask'))}`, ...body('waiting')];
    case 'notify':
      return [`${av}${st.bold(who, 'brand')} ${st.dim(t(skin, 'chat.progress'))}`, ...body('brand')];
    case 'msg': {
      if (it.to === 'user') return [`${av}${st.bold(who, 'brand')} ${st.dim(`${skin.glyphs.arrowRight} ${t(skin, 'role.you')}`)}`, ...body('brand')];
      const target = actorName(v, it.to, skin);
      const first = text.split('\n')[0] ?? '';
      const more = text.includes('\n') ? ' …' : '';
      const attSuffix = chipsLine ? `  ${st.fg('brand', chipsLine)}` : '';
      return [truncateAnsi(`  ${av}${st.muted(who)} ${st.dim(`${skin.glyphs.arrowRight} ${target}`)}  ${st.dim(first + more)}${attSuffix}`, w)];
    }
    case 'sys':
      return wrapAnsi(`· ${text}`, w - 2, '  ').map(l => `  ${st.dim(l)}`);
    case 'warn':
      return wrapAnsi(`! ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('retry', l)}`);
    case 'err':
      return wrapAnsi(`✗ ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('error', l)}`);
    case 'act':
    case 'think':
    case 'deliver':
    case 'private':
      return [];
  }
}

export interface LiveContext {
  editor: LineEditor;
  frame: number;
  toast: string;
  ctrlCArmed: boolean;
  /** Highlighted row in the suggestion list. */
  selected?: number;
  canStart?: boolean;
  canReply: boolean;
  canNote: boolean;
  canFollowUp: boolean;
  pendingAttachments?: readonly AttachmentLike[];
  suggestCtx?: SuggestionContext;
}

/** The redrawn bottom region: live crew strip (while running), command/@file suggestions, input line, status line. */
export function renderLiveRegion(
  v: RunView,
  skin: UiSkin,
  st: Styler,
  width: number,
  ctx: LiveContext,
): { lines: string[]; cursor: { row: number; col: number } } {
  const lines: string[] = [];
  const g = skin.glyphs;
  const value = ctx.editor.value;

  if (v.status === 'running' && Object.keys(v.members).length > 0) {
    lines.push(renderSquadStrip(v, skin, st, ctx.frame, Math.max(20, width - 1)));
  }

  const list = buildSuggestions(value, skin, { ...ctx.suggestCtx, beforeCursor: ctx.editor.beforeCursor });
  if (list.length) {
    const sel = Math.min(Math.max(0, ctx.selected ?? defaultSelection(list)), list.length - 1);
    const rows = 6;
    const start = Math.max(0, Math.min(sel - rows + 1, list.length - rows));
    const labelW = Math.min(34, Math.max(...list.map(s => visWidth(s.label))) + 2);
    list.slice(start, start + rows).forEach((s, i) => {
      const on = start + i === sel;
      const mark = s.current ? st.fg('done', ' ✓') : '';
      const pad = ' '.repeat(Math.max(1, labelW - visWidth(s.label)));
      const row = `${on ? st.fg('brand', g.prompt) : ' '} ${st.fg('brand', s.label)}${pad}${st.muted(s.desc)}${mark}`;
      lines.push(on ? st.selected(` ${row} `) : ` ${row}`);
    });
  }
  lines.push(st.fg('border', '─'.repeat(Math.max(1, width - 1))));
  if (ctx.pendingAttachments?.length) {
    const chipsText = formatAttachmentChipsLine(ctx.pendingAttachments);
    const clearHint = st.dim(' (/attach clear)');
    lines.push(truncateAnsi(` ${st.fg('brand', chipsText)}${clearHint}`, Math.max(20, width - 1)));
  }

  // Just the prompt glyph; its colour and the placeholder say what Enter will do.
  let role: 'waiting' | 'brand' | 'dim' = 'brand';
  let placeholder = t(skin, 'inl.phIdle');
  if (ctx.canReply) {
    role = 'waiting';
    placeholder = t(skin, 'inl.phWait', { who: askerNames(v, skin) });
  } else if (ctx.canStart) {
    placeholder = t(skin, 'inl.phReady');
  } else if (ctx.canNote) {
    placeholder = t(skin, 'inl.phRun', { who: t(skin, 'role.root') });
  } else if (ctx.canFollowUp) {
    placeholder = t(skin, 'inl.phDone');
  } else {
    role = 'dim';
  }
  if (value.startsWith('/') || value.startsWith('!')) role = 'dim';
  const promptText = `${g.prompt} `;
  const prompt = ` ${role === 'dim' ? st.dim(promptText) : st.bold(promptText, role)}`;
  const promptW = visWidth(prompt);
  const avail = Math.max(4, width - 2 - promptW);

  const before = ctx.editor.visibleBeforeCursor(avail - 1);
  const after = truncateAnsi(ctx.editor.afterCursor, Math.max(0, avail - visWidth(before)));
  const inputText = ctx.editor.isEmpty ? st.dim(truncateAnsi(placeholder, avail)) : `${before}${after}`;
  const cursorRow = lines.length;
  lines.push(`${prompt}${inputText}`);

  // One status line: boat · run status · time · cost · budget · team t/s · cache hit, then hint / toast.
  const done = v.status === 'completed' || v.status === 'stopped' || (v.status === 'idle' && Boolean(ctx.canStart));
  const boat = st.bold(brandGlyph(v, skin, ctx.frame), 'brand');
  const members = Object.values(v.members);
  const cacheReported = members.some(m => m.usage.cacheReported);
  const input = members.reduce((s, m) => s + m.usage.input, 0);
  const cached = members.reduce((s, m) => s + m.usage.cached, 0);
  const hitPair = fmtCacheHitPair(cacheReported, input, cached, v.lastCacheHit?.input ?? 0, v.lastCacheHit?.cached ?? 0);
  const rates = getTeamThroughput(v);
  const liveTps = fmtTps(rates.realtimeTps);
  const avgTps = fmtTps(rates.averageTps);
  const tps = rates.averageTps !== undefined || rates.realtimeTps !== undefined
    ? `  ${st.dim(t(skin, 'm.realtimeSpeed'))} ${st.fg('working', liveTps === '-' ? '-' : `≈${liveTps}`)}  ${st.dim(t(skin, 'm.averageSpeed'))} ${avgTps}`
    : '';
  const cache = hitPair !== '-' ? `  ${st.dim(t(skin, 'm.hit'))} ${st.fg('done', hitPair)}` : '';
  const tail = ctx.ctrlCArmed
    ? st.bold(t(skin, 'inl.ctrlc'), 'error')
    : ctx.toast
      ? st.fg('brand', `✦ ${ctx.toast}`)
      : st.dim(t(skin, done ? 'inl.hintDone' : 'inl.hint'));
  lines.push(` ${boat} ${runStatusText(v, skin, st)}  ${runMeters(v, skin, st)}${tps}${cache}  ${st.dim('·')} ${tail}`);

  return { lines, cursor: { row: cursorRow, col: promptW + visWidth(before) } };
}

export function renderInlineHeader(skin: UiSkin, st: Styler, workspace: string, width: number, source?: RunSource): string[] {
  const versionSuffix = source?.appVersion ? ` ${st.dim(`v${source.appVersion}`)}` : '';
  const lines = [`${st.bold(skin.glyphs.brandIcon, 'brand')} ${st.bold('ClawMinions', 'brand')}${versionSuffix}  ${st.muted(shortenPath(workspace, Math.max(10, width - 32)))}`];
  const res = source?.getResourceStatus?.();
  if (res) {
    const parts: string[] = [];
    if (res.activeProfileName || res.activeProfileId) {
      parts.push(`model: ${res.activeProfileName ?? res.activeProfileId}`);
    }
    const lim = source?.getLimitsConfig?.()?.limits?.maxTokens;
    if (lim) parts.push(`budget: ${Math.round(lim / 1000)}k`);
    const pOn = res.plugins.filter(p => p.enabled).length;
    const mOn = res.mcp.filter(m => m.enabled).length;
    const sOn = res.skills.filter(s => s.enabled).length;
    if (pOn) parts.push(`plugins: ${pOn}`);
    if (mOn) parts.push(`mcp: ${mOn}`);
    if (sOn) parts.push(`skills: ${sOn}`);
    if (parts.length) lines.push(`  ${st.dim(parts.join(' · '))}`);
    const activeProf = source?.listModelProfiles?.().find(p => p.active);
    if (activeProf && !activeProf.ready) {
      const msg = skin.words.lang === 'zh'
        ? `! 当前模型方案缺少环境变量 ${activeProf.missingEnv.join(', ')}（可在 models/*.json 填 apiKey，或在 ${res.globalDir ?? '~/.clawminions'}/.env 配置，或输入 /model 切换）`
        : `! Active model profile is missing ${activeProf.missingEnv.join(', ')} (set apiKey in models/*.json, configure ${res.globalDir ?? '~/.clawminions'}/.env, or run /model)`;
      lines.push(`  ${st.fg('retry', msg)}`);
    }
    for (const w of res.warnings.slice(0, 3)) {
      lines.push(`  ${st.fg('retry', `! ${w}`)}`);
    }
  }
  lines.push('');
  return lines;
}

export function renderHelp(skin: UiSkin, st: Styler, pluginCommands: ReadonlyArray<PluginSlashCommand> = []): string[] {
  const allRows = [
    ...SLASH_COMMANDS.map(c => ({ usage: `/${c.name}${c.arg ? ' ' + c.arg : ''}`, desc: t(skin, c.desc) })),
    ...pluginCommands.map(pc => ({ usage: `/${pc.name}${pc.argHint ? ' ' + pc.argHint : ''}`, desc: pc.description })),
  ];
  const nameW = Math.max(...allRows.map(r => r.usage.length)) + 3;
  return [
    st.bold(t(skin, 'inl.helpTitle')),
    ...allRows.map(r => `  ${st.fg('brand', r.usage)}${' '.repeat(Math.max(1, nameW - r.usage.length))}${st.muted(r.desc)}`),
    '',
  ];
}

/** Whole transcript as plain lines (for `--dump inline` and tests). */
export function renderInlineTranscript(v: RunView, skin: UiSkin, st: Styler, width: number, workspace: string): string[] {
  const out = renderInlineHeader(skin, st, workspace, width);
  let prevBlock = true;
  for (const it of v.items) {
    if (!inlineVisible(it)) continue;
    if (isBlock(it) && !prevBlock) out.push('');
    out.push(...renderInlineItem(it, v, skin, st, width));
    if (isBlock(it)) out.push('');
    prevBlock = isBlock(it);
  }
  const live = renderLiveRegion(v, skin, st, width, {
    editor: new LineEditor(), frame: 0, toast: '', ctrlCArmed: false,
    canReply: v.status === 'waiting', canNote: v.status === 'running', canFollowUp: v.status === 'completed' || v.status === 'stopped',
  });
  return [...out, ...live.lines];
}

export async function shouldShowStyleTip(workspace: string): Promise<boolean> {
  const marker = workspaceStyleTipFile(workspace);
  const legacyMarker = join(workspace, '.claw', '.style-tip');
  if (await stat(marker).catch(() => undefined) || await stat(legacyMarker).catch(() => undefined)) return false;
  try {
    await mkdir(dirname(marker), { recursive: true });
    await writeFile(marker, new Date().toISOString() + '\n', 'utf8');
  } catch { /* read-only workspace: show the tip every time */ }
  return true;
}

const SKIP_COMPLETE_DIRS = new Set(['.git', '.claw', '.clawminions', 'node_modules', 'dist', 'build', 'coverage', '.next', '.cache']);

export async function scanWorkspacePaths(workspace: string, maxEntries = 350): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 3 || out.length >= maxEntries) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= maxEntries) break;
      if (SKIP_COMPLETE_DIRS.has(e.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${rel}/`);
        await walk(join(dir, e.name), rel, depth + 1);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  };
  await walk(workspace, '', 0);
  return out;
}
