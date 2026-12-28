import { DEFAULT_RUNTIME_LIMITS } from '../../core/types/index.js';
import { hasSupportedImageExtension } from '../../shared/image-ext.js';
import type { PluginSlashCommand } from '../../host/index.js';
import type { RecentRunSummary } from '../../config/index.js';
import type { RunSource } from '../source/types.js';
import type { UiSkin } from '../skin/types.js';
import { listThemeNames } from '../skin/presets.js';
import type { WordKey } from '../i18n/words.js';
import { t } from './format.js';

export interface SlashCommand {
  name: string;
  aliases?: string[];
  desc: WordKey;
  arg?: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: 'attach', aliases: ['img', 'image'], desc: 'cmd.attach', arg: '<path|clear>' },
  { name: 'paste', desc: 'cmd.paste' },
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
  { name: 'update', desc: 'cmd.update' },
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
  pendingAttachmentCount?: number;
  beforeCursor?: string;
}

function buildDynamicOptions(cmdName: string, skin: UiSkin, ctx?: SuggestionContext): CommandOption[] | undefined {
  const src = ctx?.source;
  if (cmdName === 'attach') {
    const imgFiles = (ctx?.workspaceFiles ?? []).filter(f => !f.endsWith('/') && hasSupportedImageExtension(f)).slice(0, 10);
    const opts: CommandOption[] = [];
    if ((ctx?.pendingAttachmentCount ?? 0) > 0) {
      opts.push({
        value: 'clear',
        label: skin.words.lang === 'zh'
          ? `清空 ${ctx!.pendingAttachmentCount} 张待发送图片`
          : `Clear ${ctx!.pendingAttachmentCount} pending image(s)`,
      });
    }
    for (const f of imgFiles) {
      opts.push({ value: f, label: skin.words.lang === 'zh' ? '工作区图片' : 'workspace image' });
    }
    return opts.length ? opts : undefined;
  }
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
    const curConc = cfg.limits?.maxConcurrent ?? DEFAULT_RUNTIME_LIMITS.maxConcurrent;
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
    const items = src.getResourceStatus().plugins.filter(p => p.source === 'global' || p.source === 'project');
    if (!items.length) return undefined;
    return items.map(p => ({
      value: p.id,
      label: `${p.status === 'error' ? 'ERR' : p.enabled ? 'ON ' : 'OFF'} · ${p.name} (${p.source})${p.tools.length || p.commands.length ? ` [${p.tools.length}t/${p.commands.length}c]` : ''}`,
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
      const hasDynMenu = c.name === 'attach'
        || (c.name === 'model' && Boolean(ctx?.source?.listModelProfiles))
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
