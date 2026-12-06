import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runShell } from '../../capabilities/workspace/index.js';
import type { RecentRunSummary } from '../../cli/home.js';
import type { PluginSlashCommand } from '../../host/index.js';
import type { Store } from '../state/store.js';
import type { RunSource } from '../source/types.js';
import type { ConvItem, RunView } from '../model/view-model.js';
import type { UiSkin } from '../skin/types.js';
import { listThemeNames, lookupTheme } from '../skin/presets.js';
import { saveUserPreference, withWords } from '../skin/loader.js';
import { createStyler, type Styler } from '../term/ansi.js';
import { InlineScreen } from '../term/inline-screen.js';
import { KeyParser, LineEditor, type KeyEvent } from '../term/keys.js';
import { truncateAnsi, visWidth, wrapAnsi } from '../term/width.js';
import { rootId } from '../adapter/reduce.js';
import { parseLanguage, parseStyle, type WordKey } from '../i18n/words.js';
import { actorName, fmtCacheHitPair, fmtTps, itemText, renderAvatar, renderSquadStrip, t } from './format.js';
import { brandGlyph, runMeters, runStatusText, shortenPath, type PanelId } from './top-bar.js';
import { nextThemeName, runTuiApp, windowTitle } from './controller.js';
import { renderMarkdownLines } from './markdown.js';
import { renderExitReceipt } from './receipt.js';

export interface SlashCommand {
  name: string;
  aliases?: string[];
  desc: WordKey;
  arg?: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: 'model', desc: 'cmd.model', arg: '[profile]' },
  { name: 'budget', aliases: ['limits'], desc: 'cmd.budget', arg: '[tokens|preset]' },
  { name: 'stop', desc: 'cmd.stop' },
  { name: 'new', desc: 'cmd.new', arg: '[goal]' },
  { name: 'resume', desc: 'cmd.resume', arg: '[runId]' },
  { name: 'plugins', desc: 'cmd.plugins', arg: '[id]' },
  { name: 'mcp', desc: 'cmd.mcp', arg: '[server]' },
  { name: 'skills', desc: 'cmd.skills', arg: '[skill]' },
  { name: 'reload', desc: 'cmd.reload' },
  { name: 'trace', desc: 'cmd.trace', arg: '[file.html]' },
  { name: 'crew', desc: 'cmd.crew' },
  { name: 'stats', desc: 'cmd.stats' },
  { name: 'files', desc: 'cmd.files' },
  { name: 'group', desc: 'cmd.group' },
  { name: 'dashboard', desc: 'cmd.dashboard' },
  { name: 'style', desc: 'cmd.style', arg: 'ship|plain' },
  { name: 'language', aliases: ['lang'], desc: 'cmd.language', arg: 'zh|en' },
  { name: 'theme', desc: 'cmd.theme', arg: listThemeNames().join('|') },
  { name: 'help', desc: 'cmd.help' },
  { name: 'exit', aliases: ['quit'], desc: 'cmd.exit' },
];

export function findCommand(name: string): SlashCommand | undefined {
  const n = name.toLowerCase();
  return SLASH_COMMANDS.find(c => c.name === n || c.aliases?.includes(n));
}

/** Commands matching what was typed after `/`: prefix matches first, then names that merely contain it. */
export function suggestCommands(input: string): SlashCommand[] {
  if (!input.startsWith('/') || input.includes(' ')) return [];
  const q = input.slice(1).toLowerCase();
  const names = (c: SlashCommand) => [c.name, ...(c.aliases ?? [])];
  const prefix = SLASH_COMMANDS.filter(c => names(c).some(n => n.startsWith(q)));
  const contains = SLASH_COMMANDS.filter(c => !prefix.includes(c) && names(c).some(n => n.includes(q)));
  return [...prefix, ...contains];
}

interface CommandOption { value: string; label: string; current?: boolean }

/** Commands that take one of a fixed set of values open a picker instead of expecting typed arguments. */
const COMMAND_OPTIONS: Record<string, { list: (skin: UiSkin) => CommandOption[]; current: (skin: UiSkin) => string }> = {
  style: {
    list: skin => [{ value: 'ship', label: t(skin, 'style.ship') }, { value: 'plain', label: t(skin, 'style.plain') }],
    current: skin => skin.words.style,
  },
  language: {
    list: skin => [{ value: 'zh', label: t(skin, 'lang.zh') }, { value: 'en', label: t(skin, 'lang.en') }],
    current: skin => skin.words.lang,
  },
  theme: {
    list: () => listThemeNames().map(n => ({ value: n, label: n })),
    current: skin => skin.theme.name,
  },
};

export interface Suggestion {
  /** Command line to run (or, with `menu`, to put in the input to open the option picker). */
  run: string;
  label: string;
  desc: string;
  current?: boolean;
  menu?: boolean;
  /** When true, selecting this item completes an `@file` token inside the prompt editor rather than running a command. */
  atCompletion?: boolean;
}

export interface SuggestionContext {
  source?: RunSource;
  recentRuns?: ReadonlyArray<RecentRunSummary>;
  workspaceFiles?: ReadonlyArray<string>;
  beforeCursor?: string;
}

function buildDynamicOptions(cmdName: string, skin: UiSkin, ctx?: SuggestionContext): CommandOption[] | undefined {
  const src = ctx?.source;
  if (cmdName === 'model' && src?.listModelProfiles) {
    return src.listModelProfiles().map(p => ({
      value: p.id,
      label: `${p.name} (${p.aliases.length})${p.ready ? '' : ` [missing ${p.missingEnv.join(',')}]`}${p.description ? ` — ${p.description.slice(0, 44)}` : ''}`,
      current: p.active,
    }));
  }
  if (cmdName === 'budget' && src?.getLimitsConfig) {
    const cfg = src.getLimitsConfig();
    const curTokens = cfg.limits?.maxTokens ?? 0;
    const curConc = cfg.limits?.maxConcurrent ?? 4;
    const curSnap = cfg.snapshot ?? 'noop';
    return [
      { value: '0', label: skin.words.lang === 'zh' ? '不限 Token（默认）' : 'Unlimited tokens (default)', current: curTokens === 0 },
      { value: '250000', label: '250k tokens', current: curTokens === 250_000 },
      { value: '500000', label: '500k tokens', current: curTokens === 500_000 },
      { value: '1000000', label: '1M tokens', current: curTokens === 1_000_000 },
      { value: 'concurrent:2', label: 'maxConcurrent = 2', current: curConc === 2 },
      { value: 'concurrent:4', label: 'maxConcurrent = 4', current: curConc === 4 },
      { value: 'concurrent:8', label: 'maxConcurrent = 8', current: curConc === 8 },
      { value: 'snapshot:noop', label: 'snapshot = noop', current: curSnap === 'noop' },
      { value: 'snapshot:git-shadow', label: 'snapshot = git-shadow (rollback)', current: curSnap === 'git-shadow' },
      { value: 'save', label: skin.words.lang === 'zh' ? '保存当前预算到 limits.json' : 'Save current budget to limits.json' },
    ];
  }
  if (cmdName === 'resume' && ctx?.recentRuns?.length) {
    return ctx.recentRuns.map((r, idx) => ({
      value: r.runId,
      label: `[${r.status}] ${r.goal || '(no goal)'} (${r.totalTokens.toLocaleString('en-US')} tok)`,
      current: idx === 0,
    }));
  }
  if (cmdName === 'plugins' && src?.getResourceStatus) {
    const items = src.getResourceStatus().plugins.filter(p => p.source !== 'cli');
    if (!items.length) return undefined;
    return items.map(p => ({
      value: p.id,
      label: `${p.enabled ? 'ON ' : 'OFF'} · ${p.name} (${p.source})`,
      current: p.enabled,
    }));
  }
  if (cmdName === 'mcp' && src?.getResourceStatus) {
    const items = src.getResourceStatus().mcp.filter(m => m.source !== 'config');
    if (!items.length) return undefined;
    return items.map(m => ({
      value: m.name,
      label: `${m.enabled ? (m.connected ? `ON (${m.toolCount} tools)` : 'ERR') : 'OFF'} · ${m.source}${m.description ? ` — ${m.description.slice(0, 36)}` : ''}`,
      current: m.enabled,
    }));
  }
  if (cmdName === 'skills' && src?.getResourceStatus) {
    const items = src.getResourceStatus().skills;
    if (!items.length) return undefined;
    return items.map(s => ({
      value: s.name,
      label: `${s.enabled ? 'ON ' : 'OFF'} · ${s.source} — ${s.description.slice(0, 48)}`,
      current: s.enabled,
    }));
  }
  return undefined;
}

/** The selectable list under the input: matching commands, option pickers, `/skill:<name>`, or `@file` completions. */
export function buildSuggestions(input: string, skin: UiSkin, ctx?: SuggestionContext): Suggestion[] {
  // `@file` completion anywhere in the prompt
  const before = ctx?.beforeCursor ?? input;
  if (!input.startsWith('/') && ctx?.workspaceFiles?.length) {
    const atMatch = before.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      const q = atMatch[1]!.toLowerCase();
      return ctx.workspaceFiles
        .filter(f => !q || f.toLowerCase().includes(q))
        .slice(0, 8)
        .map(f => ({
          run: `@${f} `,
          label: `@${f}`,
          desc: '',
          atCompletion: true,
        }));
    }
  }

  if (!input.startsWith('/')) return [];

  // `/skill:<name>` direct skill invocation completion
  if (input.toLowerCase().startsWith('/skill:')) {
    const rest = input.slice('/skill:'.length);
    if (rest.includes(' ')) return [];
    const q = rest.toLowerCase();
    const skills = ctx?.source?.getResourceStatus?.().skills.filter(s => s.enabled) ?? [];
    return skills
      .filter(s => !q || s.name.toLowerCase().includes(q))
      .map(s => ({
        run: `/skill:${s.name} `,
        label: `/skill:${s.name}`,
        desc: s.description.slice(0, 56),
        menu: true,
      }));
  }

  const space = input.indexOf(' ');
  const pluginCmds: ReadonlyArray<PluginSlashCommand> = ctx?.source?.listPluginCommands?.() ?? [];
  if (space < 0) {
    const q = input.slice(1).toLowerCase();
    const builtins = suggestCommands(input).map(c => {
      const hasStaticMenu = Boolean(COMMAND_OPTIONS[c.name]);
      const hasDynMenu = (c.name === 'model' && Boolean(ctx?.source?.listModelProfiles))
        || (c.name === 'budget' && Boolean(ctx?.source?.getLimitsConfig))
        || (c.name === 'resume' && Boolean(ctx?.recentRuns?.length));
      const menu = hasStaticMenu || hasDynMenu;
      return {
        run: menu ? `/${c.name} ` : `/${c.name}`,
        label: `/${c.name}`,
        desc: t(skin, c.desc),
        menu,
      };
    });
    const matchedPluginCmds = pluginCmds
      .filter(pc => [pc.name, ...(pc.aliases ?? [])].some(n => n.toLowerCase().includes(q)))
      .map(pc => ({
        run: pc.argHint ? `/${pc.name} ` : `/${pc.name}`,
        label: `/${pc.name}`,
        desc: pc.description,
        menu: Boolean(pc.argHint),
      }));
    const skillQuick: Suggestion[] = (ctx?.source?.getResourceStatus?.().skills ?? [])
      .filter(s => s.enabled && (`skill:${s.name}`.includes(q) || s.name.toLowerCase().startsWith(q)))
      .slice(0, 4)
      .map(s => ({
        run: `/skill:${s.name} `,
        label: `/skill:${s.name}`,
        desc: s.description.slice(0, 50),
        menu: true,
      }));
    return [...builtins, ...matchedPluginCmds, ...skillQuick];
  }

  const cmdHead = input.slice(1, space);
  const cmd = findCommand(cmdHead);
  if (!cmd) return [];
  const q = input.slice(space + 1).trim().toLowerCase();
  const staticOpts = COMMAND_OPTIONS[cmd.name];
  if (staticOpts) {
    const current = staticOpts.current(skin);
    return staticOpts.list(skin)
      .filter(o => !q || o.value.toLowerCase().startsWith(q) || o.label.toLowerCase().startsWith(q))
      .map(o => ({ run: `/${cmd.name} ${o.value}`, label: o.value, desc: o.label === o.value ? '' : o.label, current: o.value === current }));
  }
  const dynOpts = buildDynamicOptions(cmd.name, skin, ctx);
  if (dynOpts) {
    return dynOpts
      .filter(o => !q || o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q))
      .map(o => ({ run: `/${cmd.name} ${o.value}`, label: o.value, desc: o.label, current: o.current }));
  }
  return [];
}

/** Initial highlight: the current value in an option picker, otherwise the best match. */
export const defaultSelection = (list: readonly Suggestion[]): number => Math.max(0, list.findIndex(s => s.current));

/** Acts are noisy in a scrollback; the live status line & squad strip show what everyone is doing instead. */
export const inlineVisible = (it: ConvItem): boolean => it.kind !== 'act';

const isBlock = (kind: ConvItem['kind']) => kind === 'user' || kind === 'ask' || kind === 'deliver' || kind === 'notify';

/** Scrollback lines for one conversation item (pure; used by the live app, `--dump inline` and tests). */
export function renderInlineItem(it: ConvItem, v: RunView, skin: UiSkin, st: Styler, width: number): string[] {
  const w = Math.max(20, width - 1);
  const who = actorName(v, it.from, skin);
  const sender = it.from ? v.members[it.from] : undefined;
  const av = renderAvatar(sender, v, skin, st);
  const text = itemText(v, skin, it);
  const body = (role: 'waiting' | 'done' | 'brand' | 'text') => {
    const bar = role === 'text' ? st.dim('┃ ') : st.fg(role, '┃ ');
    return renderMarkdownLines(text, w - 4, st, role).map(l => `  ${bar}${l}`);
  };

  switch (it.kind) {
    case 'user': {
      const rId = rootId(v);
      const to = it.to && it.to !== rId ? ` ${skin.glyphs.arrowRight} ${actorName(v, it.to, skin)}` : '';
      const label = `${t(skin, 'role.you')}${to} ${skin.glyphs.prompt} `;
      const lines = text.split('\n').flatMap(seg => wrapAnsi(seg || ' ', Math.max(8, w - visWidth(label))));
      return lines.map((l, i) => (i === 0 ? `${st.bold(label, 'userText')}${st.fg('userText', l)}` : `${' '.repeat(visWidth(label))}${st.fg('userText', l)}`));
    }
    case 'ask':
      return [`${av}${st.bold(who, 'waiting')} ${st.dim(t(skin, 'chat.ask'))}`, ...body('waiting')];
    case 'deliver':
      return [`${av}${st.bold(who, 'done')} ${st.dim(t(skin, 'chat.deliver'))}`, ...body('done')];
    case 'notify':
      return [`${av}${st.bold(who, 'brand')} ${st.dim(t(skin, 'chat.progress'))}`, ...body('brand')];
    case 'msg': {
      const target = actorName(v, it.to, skin);
      const first = text.split('\n')[0] ?? '';
      const more = text.includes('\n') ? ' …' : '';
      return [truncateAnsi(`  ${av}${st.muted(who)} ${st.dim(`${skin.glyphs.arrowRight} ${target}`)}  ${st.dim(first + more)}`, w)];
    }
    case 'sys':
      return wrapAnsi(`· ${text}`, w - 2, '  ').map(l => `  ${st.dim(l)}`);
    case 'warn':
      return wrapAnsi(`! ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('retry', l)}`);
    case 'err':
      return wrapAnsi(`✗ ${who !== '?' ? who + ': ' : ''}${text}`, w - 2, '  ').map(l => `  ${st.fg('error', l)}`);
    case 'act':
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

  // Just the prompt glyph; its colour and the placeholder say what Enter will do.
  let role: 'waiting' | 'brand' | 'dim' = 'brand';
  let placeholder = t(skin, 'inl.phIdle');
  if (ctx.canReply) {
    role = 'waiting';
    placeholder = t(skin, 'inl.phWait', { who: actorName(v, v.question?.actorId, skin) });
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

  let before = ctx.editor.beforeCursor;
  while (visWidth(before) > avail - 1 && before.length > 0) before = before.slice(1);
  const trimmedLeft = before.length < ctx.editor.beforeCursor.length;
  if (trimmedLeft && before.length > 0) before = '…' + before.slice(1);
  const after = truncateAnsi(ctx.editor.afterCursor, Math.max(0, avail - visWidth(before)));
  const inputText = ctx.editor.isEmpty ? st.dim(truncateAnsi(placeholder, avail)) : `${before}${after}`;
  const cursorRow = lines.length;
  lines.push(`${prompt}${inputText}`);

  // One status line: boat · run status · time · cost · budget · latest t/s · cache hit, then hint / toast.
  const done = v.status === 'completed' || v.status === 'stopped' || (v.status === 'idle' && Boolean(ctx.canStart));
  const boat = st.bold(brandGlyph(v, skin, ctx.frame), 'brand');
  const members = Object.values(v.members);
  const cacheReported = members.some(m => m.usage.cacheReported);
  const input = members.reduce((s, m) => s + m.usage.input, 0);
  const cached = members.reduce((s, m) => s + m.usage.cached, 0);
  const hitPair = fmtCacheHitPair(cacheReported, input, cached, v.lastCacheHit?.input ?? 0, v.lastCacheHit?.cached ?? 0);
  const tpsText = fmtTps(v.lastOutputRate?.tps);
  const tps = tpsText !== '-' ? `  ${st.fg('working', tpsText)}` : '';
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
  const lines = [`${st.bold(skin.glyphs.brandIcon, 'brand')} ${st.bold('ClawMinions', 'brand')}  ${st.muted(shortenPath(workspace, Math.max(10, width - 24)))}`];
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
    if (isBlock(it.kind) && !prevBlock) out.push('');
    out.push(...renderInlineItem(it, v, skin, st, width));
    if (isBlock(it.kind)) out.push('');
    prevBlock = isBlock(it.kind);
  }
  const live = renderLiveRegion(v, skin, st, width, {
    editor: new LineEditor(), frame: 0, toast: '', ctrlCArmed: false,
    canReply: v.status === 'waiting', canNote: v.status === 'running', canFollowUp: v.status === 'completed',
  });
  return [...out, ...live.lines];
}

async function shouldShowStyleTip(workspace: string): Promise<boolean> {
  const marker = join(workspace, '.claw', '.style-tip');
  if (await stat(marker).catch(() => undefined)) return false;
  try {
    await mkdir(join(workspace, '.claw'), { recursive: true });
    await writeFile(marker, new Date().toISOString() + '\n', 'utf8');
  } catch { /* read-only workspace: show the tip every time */ }
  return true;
}

const SKIP_COMPLETE_DIRS = new Set(['.git', '.claw', '.clawminions', 'node_modules', 'dist', 'build', 'coverage', '.next', '.cache']);

async function scanWorkspacePaths(workspace: string, maxEntries = 350): Promise<string[]> {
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

export interface InlineAppOptions {
  store: Store;
  source: RunSource;
  initialSkin: UiSkin;
  /** Persist `/style`, `/language`, `/theme` to ~/.clawminions/ui.json (default true). */
  persist?: boolean;
  /** Terminal streams (tests inject fakes). */
  io?: TerminalIo;
}

export interface TerminalIo {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
}

/** Default layout: one conversation in the normal scrollback, a small live region, everything else behind `/` commands. */
export async function runInlineApp(options: InlineAppOptions): Promise<void> {
  const { store, source } = options;
  const persist = options.persist ?? true;
  let skin = options.initialSkin;
  let st = createStyler(skin);
  const io = options.io;
  const out = io?.stdout ?? process.stdout;
  const screen = new InlineScreen(out, io?.stdin ?? process.stdin);
  const keys = new KeyParser();
  const editor = new LineEditor();

  let lastSeq = -1;
  let prevBlock = true;
  let pending: string[] = [];
  let overlay = false;
  let frame = 0;
  let toast = '';
  let ctrlCArmed = false;
  let exitArmed = false;
  let selected = 0;
  let selectedFor = '';
  let prevStatus = store.getSnapshot().view.status;
  let spinTimer: NodeJS.Timeout | undefined;
  let toastTimer: NodeJS.Timeout | undefined;
  let ctrlCTimer: NodeJS.Timeout | undefined;
  let exitTimer: NodeJS.Timeout | undefined;
  let recentRuns: RecentRunSummary[] = [];
  let workspaceFiles: string[] = [];
  let filesScannedAt = 0;

  pending.push(...renderInlineHeader(skin, st, source.workspace, screen.columns, source));
  if (await shouldShowStyleTip(source.workspace)) {
    pending.push(st.dim(t(skin, 'inl.tip', { style: t(skin, skin.words.style === 'ship' ? 'style.ship' : 'style.plain') })), '');
  }

  const refreshRecentRuns = () => {
    if (!source.listRecentRuns) return;
    void source.listRecentRuns().then(r => { recentRuns = r; paint(); }).catch(() => {});
  };
  const refreshWorkspaceFiles = () => {
    const now = Date.now();
    if (now - filesScannedAt < 6000) return;
    filesScannedAt = now;
    void scanWorkspacePaths(source.workspace).then(f => { workspaceFiles = f; paint(); }).catch(() => {});
  };
  refreshRecentRuns();

  const canStart = () => store.getSnapshot().view.status === 'idle' && Boolean(source.startGoal);
  const canReply = () => store.getSnapshot().view.status === 'waiting' && Boolean(source.reply);
  const canNote = () => store.getSnapshot().view.status === 'running' && Boolean(source.sendNote);
  const canFollowUp = () => {
    const s = store.getSnapshot().view.status;
    return (s === 'completed' || s === 'stopped') && Boolean(source.followUp);
  };

  const showToast = (msg: string) => {
    toast = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast = ''; paint(); }, 2800);
  };

  const suggestContext = (): SuggestionContext => ({
    source,
    recentRuns,
    workspaceFiles,
    beforeCursor: editor.beforeCursor,
  });

  const collectHistory = (v: RunView): string[] => {
    const outLines = pending;
    pending = [];
    let start = v.items.length;
    while (start > 0 && v.items[start - 1]!.seq > lastSeq) start--;
    const width = screen.columns;
    for (let i = start; i < v.items.length; i++) {
      const it = v.items[i]!;
      lastSeq = it.seq;
      if (!inlineVisible(it)) continue;
      if (isBlock(it.kind) && !prevBlock) outLines.push('');
      outLines.push(...renderInlineItem(it, v, skin, st, width));
      if (isBlock(it.kind)) outLines.push('');
      prevBlock = isBlock(it.kind);
    }
    return outLines;
  };

  const syncSignals = (v: RunView) => {
    if (v.status !== prevStatus) {
      if (v.status === 'waiting' && skin.behavior.bellOnQuestion) screen.bell();
      if (v.status === 'completed' || v.status === 'stopped') refreshRecentRuns();
      prevStatus = v.status;
    }
    if (skin.behavior.osc7501Status) {
      if (v.status === 'running') screen.setProgramStatus('working', v.goal);
      else if (v.status === 'waiting') screen.setProgramStatus('blocked', v.question?.text);
      else if (v.status === 'completed') screen.setProgramStatus('done', v.goal);
      else if (v.status === 'stopped') screen.setProgramStatus('error', v.stopReason);
    }
    if (skin.behavior.windowTitle) screen.setWindowTitle(windowTitle(v, skin));
    const spin = v.status === 'running';
    if (spin && !spinTimer) spinTimer = setInterval(() => { frame++; paint(); }, 180);
    else if (!spin && spinTimer) { clearInterval(spinTimer); spinTimer = undefined; }
  };

  /** Keep the highlight while the input stays the same; reset it whenever the typed text changes. */
  function currentSelection(): number {
    const value = editor.value;
    if (value.includes('@')) refreshWorkspaceFiles();
    if (value.startsWith('/resume')) refreshRecentRuns();
    if (value !== selectedFor) {
      selectedFor = value;
      selected = defaultSelection(buildSuggestions(value, skin, suggestContext()));
    }
    return selected;
  }

  function paint(): void {
    if (overlay) return;
    const v = store.getSnapshot().view;
    syncSignals(v);
    const history = collectHistory(v);
    const live = renderLiveRegion(v, skin, st, screen.columns, {
      editor,
      frame,
      toast,
      ctrlCArmed,
      canStart: canStart(),
      canReply: canReply(),
      canNote: canNote(),
      canFollowUp: canFollowUp(),
      selected: currentSelection(),
      suggestCtx: suggestContext(),
    });
    screen.update(history, live.lines, live.cursor);
  }

  const save = (patch: Parameters<typeof saveUserPreference>[0]) => {
    if (persist) void saveUserPreference(patch).catch(() => undefined);
  };

  const note = (what: WordKey, value: string) => {
    pending.push(`  ${st.dim('· ' + t(skin, 'inl.set', { what: t(skin, what), v: value }))}`);
  };

  const pushInfoLines = (lines: string[]) => {
    pending.push(...lines);
    paint();
  };

  const openOverlay = async (panel: PanelId, conv?: string) => {
    overlay = true;
    skin = await runTuiApp({ store, source, initialSkin: skin, initialPanel: panel, initialConv: conv, embedded: true, io });
    st = createStyler(skin);
    overlay = false;
    paint();
  };

  const dispatchUserPrompt = (promptText: string) => {
    const v = store.getSnapshot().view;
    if (canReply()) { void source.reply?.(promptText); return; }
    if (canStart()) { void source.startGoal?.(promptText); return; }
    if (canNote()) {
      try {
        source.sendNote?.(promptText);
        showToast(t(skin, 'inl.noted', { who: actorName(v, rootId(v), skin) }));
      } catch (err) {
        showToast(t(skin, 'toast.noteFail', { e: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (canFollowUp()) { void source.followUp?.(promptText); return; }
    showToast(t(skin, 'inl.cannotSend'));
  };

  let finish: () => void = () => {};

  const handleAsyncCommand = async (raw: string): Promise<void> => {
    const trimmed = raw.slice(1).trim();
    if (trimmed.toLowerCase().startsWith('skill:')) {
      const rest = trimmed.slice('skill:'.length).trim();
      const sp = rest.indexOf(' ');
      const skillName = sp >= 0 ? rest.slice(0, sp).trim() : rest;
      const taskPart = sp >= 0 ? rest.slice(sp + 1).trim() : '';
      if (!source.expandSkillCommand) {
        showToast('Skills are not available in read-only mode');
        return;
      }
      try {
        const expanded = await source.expandSkillCommand(skillName, taskPart);
        dispatchUserPrompt(expanded);
      } catch (err) {
        pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
      }
      return;
    }

    const [head = '', ...rest] = trimmed.split(/\s+/);
    const arg = rest.join(' ').trim();
    const cmd = findCommand(head);
    if (!cmd) {
      const pluginCmd = source.listPluginCommands?.().find(
        pc => pc.name.toLowerCase() === head.toLowerCase() || pc.aliases?.some(a => a.toLowerCase() === head.toLowerCase()),
      );
      if (pluginCmd && source.runPluginCommand) {
        try {
          const outMsg = await source.runPluginCommand(pluginCmd.name, arg, msg => pushInfoLines([`  ${st.dim('· ' + msg)}`]));
          if (typeof outMsg === 'string' && outMsg.trim()) {
            pushInfoLines(outMsg.trim().split('\n').map(l => `  ${st.dim(l)}`));
          }
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ /${pluginCmd.name}: ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      showToast(t(skin, 'inl.unknown', { c: '/' + head }));
      return;
    }

    switch (cmd.name) {
      case 'crew': void openOverlay('tree'); return;
      case 'stats': void openOverlay('stats'); return;
      case 'files': void openOverlay('diff'); return;
      case 'group': void openOverlay('chat', 'group'); return;
      case 'dashboard': void openOverlay('chat', 'root'); return;
      case 'model': {
        if (!source.listModelProfiles || !source.switchModelProfile) {
          showToast(t(skin, 'inl.cannotSend'));
          return;
        }
        const profiles = source.listModelProfiles();
        if (!arg) {
          const lines = [
            `  ${st.bold(t(skin, 'what.model'))}:`,
            ...profiles.map(p => {
              const mark = p.active ? st.fg('done', '✓ ') : '  ';
              const keyWarn = p.ready ? '' : st.fg('retry', ` [missing ${p.missingEnv.join(', ')}]`);
              return `    ${mark}${st.fg('brand', p.id)} — ${p.name} (${p.aliases.join(', ')})${keyWarn}`;
            }),
            '',
          ];
          pushInfoLines(lines);
          return;
        }
        try {
          const switched = await source.switchModelProfile(arg);
          store.setPrices(switched.models);
          note('what.model', `${switched.id} (${switched.name})`);
          if (!switched.ready) {
            pushInfoLines([`  ${st.fg('retry', `! Missing env: ${switched.missingEnv.join(', ')}`)}`]);
          } else {
            paint();
          }
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      case 'budget': {
        if (!source.getLimitsConfig || !source.updateLimitsConfig) {
          showToast(t(skin, 'inl.cannotSend'));
          return;
        }
        const fmtCap = (n?: number) => !n ? 'unlimited' : n.toLocaleString('en-US');
        if (!arg) {
          const cfg = source.getLimitsConfig();
          const lim = cfg.limits ?? {};
          pushInfoLines([
            `  ${st.bold(t(skin, 'what.budget'))}: maxTokens=${fmtCap(lim.maxTokens)} · maxConcurrent=${lim.maxConcurrent ?? 4} · maxMinions=${fmtCap(lim.maxMinions)} · maxTurns=${fmtCap(lim.maxTurns)} · maxSteps=${fmtCap(cfg.maxSteps)} · snapshot=${cfg.snapshot ?? 'noop'}`,
          ]);
          return;
        }
        try {
          if (arg === 'save') {
            const saved = await source.updateLimitsConfig({}, { persist: true });
            note('what.budget', `saved (${fmtCap(saved.limits?.maxTokens)} tok)`);
            paint();
            return;
          }
          if (arg.startsWith('concurrent:')) {
            const n = Number(arg.slice('concurrent:'.length));
            const updated = await source.updateLimitsConfig({ limits: { maxConcurrent: n } });
            note('what.budget', `maxConcurrent = ${updated.limits?.maxConcurrent ?? n}`);
            paint();
            return;
          }
          if (arg.startsWith('minions:')) {
            const n = Number(arg.slice('minions:'.length));
            const updated = await source.updateLimitsConfig({ limits: { maxMinions: n } });
            note('what.budget', `maxMinions = ${fmtCap(updated.limits?.maxMinions ?? n)}`);
            paint();
            return;
          }
          if (arg.startsWith('turns:')) {
            const n = Number(arg.slice('turns:'.length));
            const updated = await source.updateLimitsConfig({ limits: { maxTurns: n } });
            note('what.budget', `maxTurns = ${fmtCap(updated.limits?.maxTurns ?? n)}`);
            paint();
            return;
          }
          if (arg.startsWith('steps:')) {
            const n = Number(arg.slice('steps:'.length));
            const updated = await source.updateLimitsConfig({ maxSteps: n });
            note('what.budget', `maxSteps = ${fmtCap(updated.maxSteps ?? n)}`);
            paint();
            return;
          }
          if (arg.startsWith('snapshot:')) {
            const snap = arg.slice('snapshot:'.length).trim();
            const updated = await source.updateLimitsConfig({ snapshot: snap });
            note('what.budget', `snapshot = ${updated.snapshot}`);
            paint();
            return;
          }
          const lowerArg = arg.toLowerCase();
          const cleaned = (lowerArg === 'unlimited' || lowerArg === 'off' || lowerArg === 'none')
            ? 0
            : lowerArg.endsWith('k')
              ? Math.round(Number(arg.slice(0, -1)) * 1000)
              : lowerArg.endsWith('m')
                ? Math.round(Number(arg.slice(0, -1)) * 1_000_000)
                : Number(arg);
          if (!Number.isSafeInteger(cleaned) || cleaned < 0) {
            throw new Error('Expected token integer (0/unlimited or e.g. 500k), concurrent:N, minions:N, turns:N, steps:N, snapshot:git-shadow, or save');
          }
          const updated = await source.updateLimitsConfig({ limits: { maxTokens: cleaned, warnTokens: cleaned > 0 ? Math.floor(cleaned * 0.8) : 0 } });
          note('what.budget', `maxTokens = ${fmtCap(updated.limits?.maxTokens ?? cleaned)}`);
          paint();
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      case 'stop': {
        if (store.getSnapshot().view.status === 'running' && source.cancelRun) {
          source.cancelRun('Stopped by user');
          pushInfoLines([`  ${st.dim('· ' + t(skin, 'inl.stopped'))}`]);
        }
        return;
      }
      case 'new': {
        if (!source.startNewSession) { showToast(t(skin, 'inl.cannotSend')); return; }
        lastSeq = -1;
        prevBlock = true;
        store.reset();
        pushInfoLines([`  ${st.dim('· ' + t(skin, 'inl.newDone'))}`, '']);
        await source.startNewSession(arg || undefined);
        paint();
        return;
      }
      case 'resume': {
        if (!source.switchSessionToRun) { showToast(t(skin, 'inl.cannotSend')); return; }
        const target = arg || recentRuns[0]?.runId || 'latest';
        try {
          lastSeq = -1;
          prevBlock = true;
          store.reset();
          await source.switchSessionToRun(target);
          paint();
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      case 'plugins':
      case 'mcp':
      case 'skills': {
        if (!source.getResourceStatus) { showToast(t(skin, 'inl.cannotSend')); return; }
        const kind = cmd.name === 'plugins' ? 'plugin' : cmd.name === 'mcp' ? 'mcp' : 'skill';
        if (arg && source.toggleResource) {
          try {
            const nextState = await source.toggleResource(kind, arg);
            pushInfoLines([`  ${st.dim(`· ${cmd.name} "${arg}": ${nextState ? 'enabled' : 'disabled'}`)}`]);
          } catch (err) {
            pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
          }
          return;
        }
        const status = source.getResourceStatus();
        if (cmd.name === 'plugins') {
          if (!status.plugins.length) {
            pushInfoLines([`  ${st.dim(`· No plugins found in ${status.globalDir ?? '~/.clawminions'}/plugins or .clawminions/plugins`)}`]);
          } else {
            pushInfoLines([
              `  ${st.bold('Plugins')}:`,
              ...status.plugins.map(p => `    ${p.enabled ? st.fg('done', '✓') : st.dim('○')} ${st.fg('brand', p.id)} (${p.source}) — ${p.entryPath}${p.error ? st.fg('error', ` [${p.error}]`) : ''}`),
              '',
            ]);
          }
        } else if (cmd.name === 'mcp') {
          if (!status.mcp.length) {
            pushInfoLines([`  ${st.dim(`· No MCP servers configured in ${status.globalDir ?? '~/.clawminions'}/mcp or .clawminions/mcp`)}`]);
          } else {
            pushInfoLines([
              `  ${st.bold('MCP Servers')}:`,
              ...status.mcp.map(m => {
                const badge = !m.enabled ? st.dim('○ off') : m.connected ? st.fg('done', `✓ ${m.toolCount} tools`) : st.fg('error', '✗ err');
                return `    ${badge}  ${st.fg('brand', m.name)} (${m.source})${m.description ? ` — ${m.description}` : ''}${m.error ? st.fg('error', ` [${m.error}]`) : ''}`;
              }),
              '',
            ]);
          }
        } else {
          if (!status.skills.length) {
            pushInfoLines([`  ${st.dim(`· No skills found in ${status.globalDir ?? '~/.clawminions'}/skills or .clawminions/skills`)}`]);
          } else {
            pushInfoLines([
              `  ${st.bold('Skills')} (use /skill:<name> <task> or let minions load automatically):`,
              ...status.skills.map(s => `    ${s.enabled ? st.fg('done', '✓') : st.dim('○')} ${st.fg('brand', s.name)} (${s.source}) — ${s.description}`),
              '',
            ]);
          }
        }
        return;
      }
      case 'reload': {
        if (!source.reloadResources) { showToast(t(skin, 'inl.cannotSend')); return; }
        try {
          const res = await source.reloadResources();
          store.setPrices(source.prices ?? {});
          filesScannedAt = 0;
          refreshWorkspaceFiles();
          refreshRecentRuns();
          pushInfoLines([`  ${st.dim('· ' + t(skin, 'inl.reloaded', {
            m: res.activeProfileName ?? res.activeProfileId ?? '-',
            p: res.plugins.filter(p => p.enabled).length,
            mcp: res.mcp.filter(m => m.enabled).length,
            s: res.skills.filter(s => s.enabled).length,
          }))}`]);
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      case 'trace': {
        if (!source.exportTraceReport) { showToast(t(skin, 'inl.cannotSend')); return; }
        try {
          const reportPath = await source.exportTraceReport(arg || undefined);
          pushInfoLines([`  ${st.fg('done', '✓')} ${st.dim(`Trace HTML: ${reportPath}`)}`]);
        } catch (err) {
          pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`]);
        }
        return;
      }
      case 'style': {
        const style = parseStyle(arg) ?? (skin.words.style === 'ship' ? 'plain' : 'ship');
        skin = withWords(skin, { style });
        save({ style });
        note('what.style', t(skin, style === 'ship' ? 'style.ship' : 'style.plain'));
        paint();
        return;
      }
      case 'language': {
        const language = parseLanguage(arg) ?? (skin.words.lang === 'zh' ? 'en' : 'zh');
        skin = withWords(skin, { language });
        save({ language });
        note('what.language', t(skin, language === 'zh' ? 'lang.zh' : 'lang.en'));
        paint();
        return;
      }
      case 'theme': {
        const wanted = arg.trim().toLowerCase();
        const name = wanted && listThemeNames().includes(wanted) ? wanted : nextThemeName(skin.theme.name);
        skin = { ...skin, theme: lookupTheme(name) };
        st = createStyler(skin);
        save({ theme: name });
        note('what.theme', name);
        paint();
        return;
      }
      case 'help':
        pushInfoLines(renderHelp(skin, st, source.listPluginCommands?.() ?? []));
        return;
      case 'exit': {
        const s = store.getSnapshot().view.status;
        if (s === 'completed' || s === 'stopped' || s === 'idle' || exitArmed) { finish(); return; }
        exitArmed = true;
        showToast(t(skin, 'inl.exitRunning'));
        clearTimeout(exitTimer);
        exitTimer = setTimeout(() => { exitArmed = false; }, 5000);
        return;
      }
    }
  };

  const runBangCommand = async (bangLine: string): Promise<void> => {
    const shellCmd = bangLine.replace(/^!+/, '').trim();
    if (!shellCmd) return;
    pushInfoLines([`${st.bold('$ ' + shellCmd, 'brand')}`]);
    try {
      const ac = new AbortController();
      const res = await runShell(
        shellCmd,
        { minionId: 'user', workspace: source.workspace, signal: ac.signal, runtime: null as never, emit: () => {} },
        30_000,
        6_000,
      );
      const combined = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
      const lines = (combined || `(exit ${String(res.exitCode ?? 0)})`).split('\n').map(l => `  ${st.muted(l)}`);
      if (res.exitCode && res.exitCode !== 0) lines.push(`  ${st.fg('error', `(exit ${res.exitCode})`)}`);
      lines.push('');
      pushInfoLines(lines);
    } catch (err) {
      pushInfoLines([`  ${st.fg('error', `✗ ${err instanceof Error ? err.message : String(err)}`)}`, '']);
    }
  };

  const submit = () => {
    const text = editor.submitValue().trim();
    if (!text) return;
    editor.recordHistory(editor.value);
    editor.clear();
    if (text.startsWith('!')) { void runBangCommand(text); return; }
    if (text.startsWith('/')) { void handleAsyncCommand(text); return; }
    dispatchUserPrompt(text);
  };

  const handleKey = (ev: KeyEvent): boolean => {
    if (ev.kind === 'ctrl' && ev.key === 'c') {
      const s = store.getSnapshot().view.status;
      if (ctrlCArmed || s === 'completed' || s === 'stopped' || s === 'idle') return true;
      ctrlCArmed = true;
      clearTimeout(ctrlCTimer);
      ctrlCTimer = setTimeout(() => { ctrlCArmed = false; paint(); }, 2000);
      return false;
    }
    const list = buildSuggestions(editor.value, skin, suggestContext());
    if (list.length) {
      const sel = Math.min(currentSelection(), list.length - 1);
      const pick = list[sel]!;
      if (ev.kind === 'up' || ev.kind === 'down') {
        selected = (sel + (ev.kind === 'up' ? -1 : 1) + list.length) % list.length;
        return false;
      }
      if (ev.kind === 'tab') {
        if (pick.atCompletion) editor.completeAtToken(pick.run);
        else editor.set(pick.run);
        return false;
      }
      if (ev.kind === 'enter') {
        if (pick.atCompletion) {
          editor.completeAtToken(pick.run);
          return false;
        }
        if (pick.menu) editor.set(pick.run);
        else {
          editor.recordHistory(pick.run);
          editor.clear();
          void handleAsyncCommand(pick.run);
        }
        return false;
      }
    }
    if (ev.kind === 'up') { editor.historyPrev(); return false; }
    if (ev.kind === 'down') { editor.historyNext(); return false; }
    if (ev.kind === 'enter') { submit(); return false; }
    if (ev.kind === 'escape') {
      if (!editor.isEmpty) {
        editor.clear();
      } else if (store.getSnapshot().view.status === 'running' && source.cancelRun) {
        source.cancelRun('Stopped by user');
        pending.push(`  ${st.dim('· ' + t(skin, 'inl.stopped'))}`);
      }
      return false;
    }
    editor.handle(ev);
    return false;
  };

  await new Promise<void>(resolveExit => {
    let done = false;
    finish = () => {
      if (done) return;
      done = true;
      clearInterval(spinTimer);
      clearTimeout(toastTimer);
      clearTimeout(ctrlCTimer);
      clearTimeout(exitTimer);
      unsub();
      paint();
      source.stop();
      screen.stop();
      resolveExit();
    };
    screen.start(chunk => {
      if (overlay) return;
      for (const ev of keys.feed(chunk)) {
        if (handleKey(ev)) { finish(); return; }
      }
      paint();
    }, () => paint());
    const unsub = store.subscribe(() => paint());
    paint();
    void source.start(store.apply, store.hydrate);
  });

  store.flush();
  const exitView = store.getSnapshot().view;
  if (skin.behavior.receiptOnExit && exitView.status !== 'idle') {
    out.write(renderExitReceipt(exitView, skin, st, {
      sourceLabel: source.label,
      hosted: source.hosted,
      compact: true,
    }));
  }
}
