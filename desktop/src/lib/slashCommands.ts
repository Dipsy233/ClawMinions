import type {
  LimitsConfig,
  ModelProfileInfo,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

export interface BuiltinSlashCommand {
  name: string;
  aliases?: string[];
  argHint?: string;
  desc: string;
  /** Opens a second-level dynamic option list when followed by a space, or opens its modal if run bare. */
  hasOptions?: boolean;
}

export const DESKTOP_SLASH_COMMANDS: readonly BuiltinSlashCommand[] = [
  { name: 'model', argHint: '[profile]', desc: '打开模型配置中心，或直接切换本机模型方案', hasOptions: true },
  { name: 'compact', argHint: '[now|@成员|config]', desc: '立即压缩当前/指定成员上下文，或用 config 打开压缩设置', hasOptions: true },
  { name: 'budget', aliases: ['limits'], argHint: '[tokens|preset|save]', desc: '调整 Token 预算、并发上限与快照模式', hasOptions: true },
  { name: 'new', argHint: '[goal]', desc: '开启全新会话（可附带目标直接启动）' },
  { name: 'resume', argHint: '[runId]', desc: '恢复当前工作区历史运行', hasOptions: true },
  { name: 'retry', argHint: '[@成员]', desc: '不发新消息，原地重试异常/已暂停成员的上一次唤醒', hasOptions: true },
  { name: 'stop', desc: '合作式停止当前正在执行的任务' },
  { name: 'workspace', aliases: ['ws'], desc: '弹出目录选择器切换本地工作区' },
  { name: 'sessions', desc: '展开 / 收起左侧按目录分组的会话栏' },
  { name: 'crew', desc: '展开 / 收起成员与文件列表' },
  { name: 'group', desc: '切换至团队群聊视图' },
  { name: 'stats', desc: '切换至统计（快 · 准 · 省与活动泳道）' },
  { name: 'files', desc: '展开右侧产物抽屉并查看文件变更 Diff' },
  { name: 'preview', desc: '展开右侧产物抽屉并查看实时预览' },
  { name: 'trace', argHint: '[file.html]', desc: '导出并打开离线 HTML 并发泳道甘特报告' },
  { name: 'plugins', argHint: '[id]', desc: '查看或切换插件启用状态', hasOptions: true },
  { name: 'mcp', argHint: '[server]', desc: '查看或切换 MCP 服务启用状态', hasOptions: true },
  { name: 'skills', argHint: '[skill]', desc: '查看或切换 SKILL.md 技能启用状态', hasOptions: true },
  { name: 'reload', desc: '热重载 .env、模型配置、预算、插件、MCP 与技能' },
  { name: 'demo', desc: '切换实时工作区 / v6.2 六阶段交互演示' },
  { name: 'prefs', aliases: ['settings'], desc: '打开个性化偏好设置（默认 @ 跟随、提示音、外观与主题）' },
  { name: 'update', aliases: ['version', 'about'], desc: '查看版本信息并检查 GitHub 最新更新' },
  { name: 'help', desc: '查看所有可用斜杠命令说明' },
];
export interface SlashSuggestion {
  /** Text inserted into input (or executed immediately when `execute` is true). */
  value: string;
  label: string;
  argHint?: string;
  desc: string;
  badge?: string;
  current?: boolean;
  /** When true, pressing Enter/click puts `value` into input (e.g. `/skill:foo ` or `/model `) instead of running immediately. */
  insertOnly?: boolean;
}

export interface SlashSuggestionContext {
  profiles: ModelProfileInfo[];
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  members?: Array<{ id: string; name: string; status?: string; retryable?: boolean }>;
}

export function findBuiltinCommand(name: string): BuiltinSlashCommand | undefined {
  const lower = name.trim().toLowerCase();
  return DESKTOP_SLASH_COMMANDS.find(
    (c) => c.name === lower || c.aliases?.some((a) => a === lower),
  );
}

function buildDynamicOptions(cmdName: string, ctx: SlashSuggestionContext): SlashSuggestion[] {
  if (cmdName === 'model') {
    return ctx.profiles.map((p) => ({
      value: `/model ${p.id}`,
      label: p.id,
      desc: `${p.name} (${p.aliases.length} 个别名)${p.ready ? '' : ` · 缺 ${p.missingEnv.join(',')}`}`,
      badge: p.source === 'project' ? '项目' : p.source === 'global' ? '全局' : '单文件',
      current: p.active,
    }));
  }

  if (cmdName === 'retry') {
    const memberOpts: SlashSuggestion[] = (ctx.members ?? [])
      .filter((m) => m.retryable === true)
      .map((m) => ({
        value: `/retry @${m.name}`,
        label: `@${m.name}`,
        desc: `原地重试 ${m.name} (${m.id}) 上一次中断或失败的唤醒`,
        badge: m.status === 'failed' ? '异常' : '成员',
      }));
    if (!memberOpts.length) return [];
    return [
      { value: '/retry', label: '(异常或暂停成员)', desc: '原地重试异常或暂停成员（不注入新消息）', badge: '默认' },
      ...memberOpts,
    ];
  }

  if (cmdName === 'compact') {
    const memberOpts: SlashSuggestion[] = (ctx.members ?? [])
      .filter((m) => m.status !== 'retired')
      .map((m) => ({
        value: `/compact @${m.name}`,
        label: `@${m.name}`,
        desc: `立即压缩 ${m.name} (${m.id}) 的上下文历史`,
        badge: m.status === 'running' ? '排队压缩' : '成员',
      }));
    return [
      { value: '/compact now', label: 'now', desc: '立即压缩当前聚焦成员（或领队）的上下文', badge: '默认' },
      ...memberOpts,
      { value: '/compact config', label: 'config', desc: '打开自动上下文压缩规则设置弹窗', badge: '设置' },
    ];
  }

  if (cmdName === 'budget') {
    const curTokens = ctx.limits.limits?.maxTokens ?? 0;
    const curConc = ctx.limits.limits?.maxConcurrent ?? 5;
    const curSnap = ctx.limits.snapshot ?? 'noop';
    return [
      { value: '/budget 0', label: '0', desc: '不限 Token（默认）', current: curTokens === 0 },
      { value: '/budget 250000', label: '250000', desc: '250k Token 上限', current: curTokens === 250_000 },
      { value: '/budget 500000', label: '500000', desc: '500k Token 上限', current: curTokens === 500_000 },
      { value: '/budget 1000000', label: '1000000', desc: '1M Token 上限', current: curTokens === 1_000_000 },
      { value: '/budget concurrent:2', label: 'concurrent:2', desc: '最大并发请求 = 2', current: curConc === 2 },
      { value: '/budget concurrent:5', label: 'concurrent:5', desc: '最大并发请求 = 5', current: curConc === 5 },
      { value: '/budget concurrent:8', label: 'concurrent:8', desc: '最大并发请求 = 8', current: curConc === 8 },
      { value: '/budget snapshot:noop', label: 'snapshot:noop', desc: '关闭快照回滚', current: curSnap === 'noop' },
      { value: '/budget snapshot:git-shadow', label: 'snapshot:git-shadow', desc: '启用 git-shadow 无痕快照', current: curSnap === 'git-shadow' },
      { value: '/budget save', label: 'save', desc: '将当前预算持久化写入 limits.json' },
    ];
  }

  if (cmdName === 'resume') {
    return ctx.recentRuns.map((r, idx) => ({
      value: `/resume ${r.runId}`,
      label: r.runId,
      desc: `[${r.status}] ${(r.goal || '(无目标)').replace(/\s+/g, ' ').slice(0, 64)}`,
      badge: r.totalTokens ? `${Math.round(r.totalTokens / 1000)}k tok` : undefined,
      current: idx === 0,
    }));
  }

  if (cmdName === 'plugins' && ctx.resources) {
    return ctx.resources.plugins
      .filter((p) => p.source !== 'cli')
      .map((p) => ({
        value: `/plugins ${p.id}`,
        label: p.id,
        desc: `${p.name} (${p.source})`,
        badge: p.enabled ? 'ON' : 'OFF',
        current: p.enabled,
      }));
  }

  if (cmdName === 'mcp' && ctx.resources) {
    return ctx.resources.mcp
      .filter((m) => m.source !== 'config')
      .map((m) => ({
        value: `/mcp ${m.name}`,
        label: m.name,
        desc: m.error ? m.error : `${m.connected ? `已连接 · ${m.toolCount} tools` : '未连接'} (${m.source})`,
        badge: m.enabled ? 'ON' : 'OFF',
        current: m.enabled,
      }));
  }

  if (cmdName === 'skills' && ctx.resources) {
    return ctx.resources.skills.map((s) => ({
      value: `/skills ${s.name}`,
      label: s.name,
      desc: s.description.slice(0, 64),
      badge: s.enabled ? 'ON' : 'OFF',
      current: s.enabled,
    }));
  }

  return [];
}

/**
 * Compute autocomplete candidates for `/` input (matching CLI prefix-first + dynamic sub-options + /skill:<name>).
 */
export function buildSlashSuggestions(rawInput: string, ctx: SlashSuggestionContext): SlashSuggestion[] {
  if (!rawInput.startsWith('/') || rawInput.includes('\n')) return [];

  // Direct `/skill:<name>` completion
  if (rawInput.toLowerCase().startsWith('/skill:')) {
    const rest = rawInput.slice('/skill:'.length);
    if (rest.includes(' ')) return [];
    const q = rest.toLowerCase();
    const enabledSkills = (ctx.resources?.skills ?? []).filter((s) => s.enabled);
    return enabledSkills
      .filter((s) => !q || s.name.toLowerCase().includes(q))
      .map((s) => ({
        value: `/skill:${s.name} `,
        label: `/skill:${s.name}`,
        argHint: '[task]',
        desc: s.description.slice(0, 68),
        badge: 'skill',
        insertOnly: true,
      }));
  }

  const spaceIdx = rawInput.indexOf(' ');
  if (spaceIdx < 0) {
    const q = rawInput.slice(1).toLowerCase();
    const names = (c: BuiltinSlashCommand) => [c.name, ...(c.aliases ?? [])];
    const prefixBuiltins = DESKTOP_SLASH_COMMANDS.filter((c) => names(c).some((n) => n.startsWith(q)));
    const containsBuiltins = DESKTOP_SLASH_COMMANDS.filter(
      (c) => !prefixBuiltins.includes(c) && names(c).some((n) => n.includes(q)),
    );

    const builtins: SlashSuggestion[] = [...prefixBuiltins, ...containsBuiltins].map((c) => ({
      value: `/${c.name}`,
      label: `/${c.name}`,
      argHint: c.argHint,
      desc: c.desc,
    }));

    const plugins: SlashSuggestion[] = ctx.pluginCommands
      .filter((pc) => [pc.name, ...(pc.aliases ?? []), pc.pluginId ?? ''].some((n) => n.toLowerCase().includes(q)))
      .map((pc) => ({
        value: pc.argHint ? `/${pc.name} ` : `/${pc.name}`,
        label: `/${pc.name}`,
        argHint: pc.argHint,
        desc: pc.description,
        badge: pc.pluginId ? `plugin:${pc.pluginId}` : 'plugin',
        insertOnly: Boolean(pc.argHint),
      }));
    const skillQuick: SlashSuggestion[] = (ctx.resources?.skills ?? [])
      .filter((s) => s.enabled && (`skill:${s.name}`.toLowerCase().includes(q) || s.name.toLowerCase().startsWith(q)))
      .slice(0, 5)
      .map((s) => ({
        value: `/skill:${s.name} `,
        label: `/skill:${s.name}`,
        argHint: '[task]',
        desc: s.description.slice(0, 60),
        badge: 'skill',
        insertOnly: true,
      }));

    return [...builtins, ...plugins, ...skillQuick];
  }

  // Sub-option picker after `/cmd `
  const cmdHead = rawInput.slice(1, spaceIdx);
  const cmd = findBuiltinCommand(cmdHead);
  if (!cmd || !cmd.hasOptions) return [];
  const argQuery = rawInput.slice(spaceIdx + 1).trim().toLowerCase();
  const options = buildDynamicOptions(cmd.name, ctx);
  return options.filter(
    (o) =>
      !argQuery ||
      o.label.toLowerCase().includes(argQuery) ||
      o.desc.toLowerCase().includes(argQuery),
  );
}

/** Parse `/budget <arg>` expressions (e.g. `250k`, `1m`, `0`, `concurrent:4`, `minions:8`, `snapshot:git-shadow`, `save`). */
export function parseBudgetCommandArg(arg: string): { patch?: LimitsConfig; persist?: boolean; error?: string } {
  const tokens = arg.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return {};
  const patch: LimitsConfig = {};
  let persist = false;

  for (const tok of tokens) {
    const lower = tok.toLowerCase();
    if (lower === 'save') {
      persist = true;
      continue;
    }
    if (lower.startsWith('concurrent:')) {
      const n = Number(lower.slice('concurrent:'.length));
      if (!Number.isSafeInteger(n) || n < 1) return { error: `无效并发数：${tok}` };
      patch.limits = { ...patch.limits, maxConcurrent: n };
      continue;
    }
    if (lower.startsWith('minions:')) {
      const n = Number(lower.slice('minions:'.length));
      if (!Number.isSafeInteger(n) || n < 0) return { error: `无效成员上限：${tok}` };
      patch.limits = { ...patch.limits, maxMinions: n };
      continue;
    }
    if (lower.startsWith('snapshot:')) {
      const mode = tok.slice('snapshot:'.length).trim();
      if (!mode) return { error: 'snapshot 模式不能为空' };
      patch.snapshot = mode;
      continue;
    }
    const km = lower.match(/^(\d+(?:\.\d+)?)([km])?$/);
    if (km) {
      const base = Number(km[1]);
      const mult = km[2] === 'm' ? 1_000_000 : km[2] === 'k' ? 1_000 : 1;
      const val = Math.round(base * mult);
      if (!Number.isSafeInteger(val) || val < 0) return { error: `无效 Token 上限：${tok}` };
      patch.limits = {
        ...patch.limits,
        maxTokens: val,
        warnTokens: val > 0 ? Math.floor(val * 0.8) : 0,
      };
      continue;
    }
    return { error: `未知预算参数：${tok}（支持如 0 / 500k / concurrent:4 / minions:8 / snapshot:git-shadow / save）` };
  }
  return { patch, persist };
}
