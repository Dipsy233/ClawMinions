import { existsSync } from 'node:fs';
import { mkdir, open, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import type { McpServerConfig } from '../capabilities/mcp/index.js';
import { discoverSkills, type DiscoveredSkill } from '../capabilities/skills/index.js';
import { DEFAULT_COMPACT, type CompactConfig, type JsonObject, type ModelConfig } from '../core/types/index.js';
import { resolvePluginDirectoryEntry } from '../host/index.js';
import {
  applyModelDefaults, MODEL_DEFAULT_KEYS, parseCompactConfig, parseJsonc, parseLimitsConfig, RUNTIME_EXEC_KEYS, validateMcpServerEntry, validateModelsMap,
  type ClawLimitsConfig,
} from './config.js';

export const getGlobalClawDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWMINIONS_DIR?.trim() ? resolve(env.CLAWMINIONS_DIR.trim()) : join(homedir(), '.clawminions');

export const getProjectClawDir = (workspace: string): string => join(resolve(workspace), '.clawminions');

export interface ModelProfile {
  id: string;
  name: string;
  description?: string;
  source: 'global' | 'project';
  filePath: string;
  defaultModel: string;
  models: Record<string, ModelConfig>;
  /** Optional metadata readable by plugins via `api.onModelSwitch` (e.g. custom budget preset). */
  meta?: JsonObject;
  ready: boolean;
  missingEnv: string[];
}

export interface DiscoveredPlugin {
  id: string;
  name: string;
  entryPath: string;
  source: 'global' | 'project';
  enabled: boolean;
}

export interface DiscoveredMcpEntry {
  name: string;
  config: McpServerConfig;
  source: 'global' | 'project';
  filePath: string;
  enabled: boolean;
}

export interface ClawSettings {
  activeModelProfile?: string;
  disabledPlugins?: string[];
  disabledMcp?: string[];
  disabledSkills?: string[];
  promptFile?: string;
}

export interface RecentRunSummary {
  runId: string;
  directory: string;
  status: string;
  goal: string;
  updatedAt: string;
  totalTokens: number;
}

const DEFAULT_LIMITS_TEMPLATE: ClawLimitsConfig = {
  limits: {
    maxMinions: 0,
    maxConcurrent: 4,
    maxTurns: 0,
    maxTokens: 0,
    warnTokens: 0,
    maxDeadlockWakeups: 1,
  },
  maxSteps: 0,
  maxStalledSteps: 3,
  maxOutputChars: 16_000,
  commandTimeoutMs: 120_000,
  requestTimeoutMs: 300_000,
  streamIdleTimeoutMs: 90_000,
  maxRetries: 2,
  retryBaseDelayMs: 1_000,
  maxRetryDelayMs: 30_000,
  snapshot: 'noop',
};

const EXAMPLE_LIMITS_TEXT = `{
  // 规模与成本上限：0 表示不限制（默认），避免复杂任务中途被人为截断；测试或控费场景可按需设为正整数
  // Scale & cost caps: 0 = unlimited (default) so large tasks never cut off mid-flight; set positive integers when needed
  "limits": {
    "maxMinions": 0,
    "maxConcurrent": 4,
    "maxTurns": 0,
    "maxTokens": 0,
    "warnTokens": 0,
    "maxDeadlockWakeups": 1
  },
  // 单次唤醒步数上限（0 = 不限制；maxStalledSteps = 3 仍会自动拦截死循环重复调用）
  // Steps per wake (0 = unlimited; maxStalledSteps = 3 still guards against stuck repeat loops)
  "maxSteps": 0,
  "maxStalledSteps": 3,
  "maxOutputChars": 16000,
  "commandTimeoutMs": 120000,
  "requestTimeoutMs": 300000,
  "streamIdleTimeoutMs": 90000,
  "maxRetries": 2,
  "retryBaseDelayMs": 1000,
  "maxRetryDelayMs": 30000,
  "snapshot": "noop"
}
`;

const EXAMPLE_MODEL_PROFILE_TEXT = `{
  // 模型方案名称与简介（支持 // 与 /* */ 注释；注释掉即回退默认/全局值）
  // Profile display name & description (supports // and /* */ comments; comment out any field to use default/global)
  "name": "Official 3-Tier Example",
  "description": "Planner + Manager + Worker setup (global defaults at top, per-model overrides below)",

  // ==================== 文件全局默认配置 / File-Level Global Defaults ====================
  // 下方未单独配置的模型自动继承这些设置 / Models below inherit these automatically unless overridden locally

  // 请求协议格式（不写默认 "openai-chat"）
  // Request protocol (default: "openai-chat")
  // Options: "openai-chat" | "openai-responses" | "anthropic-messages" | "google-gemini"
  "protocol": "openai-chat",

  // 接口基址（不写则按 protocol 自动使用官方默认地址）
  // API base URL (omit to use the official default endpoint for the chosen protocol)
  "baseUrl": "https://api.openai.com/v1",

  // 直接填写明文 API Key（本地推荐；CI/共享仓库也可改用 "apiKeyEnv": "OPENAI_API_KEY"）
  // Plaintext API key (recommended locally; for CI/shared repos you may use "apiKeyEnv": "OPENAI_API_KEY")
  "apiKey": "",

  // 全局默认模型 ID（下方角色未写 model 时自动继承此值）
  // Global default model ID (inherited by any alias below that omits "model")
  "model": "gpt-4.1-mini",

  // 最大输入上下文窗口（不写不限制，供自适应历史折叠参考）
  // Max input context window in tokens (used for adaptive history compaction)
  "contextWindowTokens": 128000,

  // 单次最大输出 Token（不写由服务端决定，Anthropic 协议默认 8192）
  // Max output tokens per request (omit for server default; Anthropic defaults to 8192)
  "maxTokens": 16384,

  // 是否启用 SSE 流式输出（不写默认 true）
  // Enable SSE streaming responses (default: true)
  "stream": true,

  // 全局自定义请求头（取消注释生效，所有模型继承；单模型可按 key 补充或覆盖）
  // Global custom HTTP headers (uncomment to enable; inherited & merged per key by models below)
  // "headers": {
  //   "X-Title": "ClawMinions",
  //   "HTTP-Referer": "https://example.com"
  // },

  // 全局思考等级（不写默认关闭；可选: "none" | "low" | "medium" | "high"）
  // Global thinking/reasoning level (default: off; options: "none" | "low" | "medium" | "high")
  // "thinkingLevel": "low",

  // 透传给服务端的自定义请求体参数（所有模型继承，单模型可按 key 覆盖）
  // Extra provider-specific request body options (inherited & merged per key)
  // "requestOptions": {
  //   "temperature": 0.2
  // },

  // 初始入口（大副/领队）默认使用的模型别名
  // Default model alias used by the entry root minion
  "defaultModel": "planner",

  // ==================== 各模型局部配置 / Per-Model Local Overrides ====================
  // 局部配置优先于文件全局默认，仅写与全局不同的字段即可
  // Local fields override global defaults above; omit anything you want to inherit
  "models": {
    "planner": {
      // 覆盖全局模型与思考等级；未写的 protocol / baseUrl / apiKey / headers 自动继承全局
      // Overrides model & thinkingLevel; inherits protocol, baseUrl, apiKey, headers from top-level
      "model": "gpt-4.1",
      "description": "Entry architect tier for requirement triage, system decomposition, and team planning",
      "thinkingLevel": "high",
      "maxTokens": 16384
    },
    "manager": {
      // 未写 model，自动继承文件顶部全局 "model" / Inherits top-level "model" automatically
      "description": "Coordination tier for sub-team management, cross-unit integration, and verification",
      "thinkingLevel": "low",
      "maxTokens": 12288
    },
    "worker": {
      "description": "Fast execution tier for module implementation, data/script processing, and unit fixes",
      "maxTokens": 8192
    }

    // 多提供商混搭示例：取消注释即可在同一方案中混用不同协议 / 端点 / 密钥 / 请求头
    // Mixed-provider example: uncomment to mix different protocols, endpoints, keys, and custom headers
    // ,
    // "claude": {
    //   "protocol": "anthropic-messages",
    //   "baseUrl": "https://api.anthropic.com/v1",
    //   "apiKey": "sk-ant-...",
    //   "model": "claude-sonnet-4-5",
    //   "description": "Anthropic coding specialist",
    //   "contextWindowTokens": 200000,
    //   "maxTokens": 16384,
    //   "headers": {
    //     "anthropic-beta": "prompt-caching-2024-07-31"
    //   }
    // }
  }
}
`;

const isJsonConfigFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return !name.startsWith('.') && (lower.endsWith('.json') || lower.endsWith('.jsonc'));
};

const stripJsonConfigExt = (name: string): string =>
  name.toLowerCase().endsWith('.jsonc') ? name.slice(0, -6) : name.slice(0, -5);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (isRecord(raw)) return raw;
  } catch { /* missing or invalid optional file */ }
  return undefined;
}

/**
 * Initialize `~/.clawminions/{models,plugins,mcp,skills}` and shared `limits.json` and `compact.json` on first run.
 * If `models/` is empty and an existing `claw.config.local.json` is present in `importFromDir`,
 * automatically migrates its models into `models/default.json` and its limits into `limits.json`.
 */
export async function ensureClawHomeScaffold(
  globalDir: string,
  options: { importFromDir?: string } = {},
): Promise<{ importedFromLocal?: boolean }> {
  await Promise.all([
    mkdir(join(globalDir, 'models'), { recursive: true }),
    mkdir(join(globalDir, 'plugins'), { recursive: true }),
    mkdir(join(globalDir, 'mcp'), { recursive: true }),
    mkdir(join(globalDir, 'skills'), { recursive: true }),
  ]);

  const limitsPath = join(globalDir, 'limits.json');
  const compactPath = join(globalDir, 'compact.json');
  let compact: CompactConfig = DEFAULT_COMPACT;
  const existingModels = (await readdir(join(globalDir, 'models')).catch(() => []))
    .filter(isJsonConfigFile);

  let importedFromLocal = false;
  if (existingModels.length === 0 && options.importFromDir) {
    const legacyPath = join(resolve(options.importFromDir), 'claw.config.local.json');
    const legacy = await readJsonOptional(legacyPath);
    if (legacy && typeof legacy.defaultModel === 'string' && isRecord(legacy.models)) {
      if (legacy.compact !== undefined && !existsSync(compactPath)) compact = { ...DEFAULT_COMPACT, ...parseCompactConfig(legacy.compact) };
      const profilePayload: Record<string, unknown> = {
        name: 'Default (Migrated Local)',
        description: 'Imported from claw.config.local.json',
        defaultModel: legacy.defaultModel,
        models: legacy.models,
      };
      for (const key of MODEL_DEFAULT_KEYS) {
        if (legacy[key] !== undefined) profilePayload[key] = legacy[key];
      }
      await writeFile(join(globalDir, 'models', 'default.json'), `${JSON.stringify(profilePayload, null, 2)}\n`, 'utf8');
      if (!existsSync(limitsPath)) {
        const migratedLimits: Record<string, unknown> = { ...DEFAULT_LIMITS_TEMPLATE };
        if (isRecord(legacy.limits)) migratedLimits.limits = { ...DEFAULT_LIMITS_TEMPLATE.limits, ...legacy.limits };
        for (const key of [...RUNTIME_EXEC_KEYS, 'snapshot', 'snapshotExclude'] as const) {
          if (legacy[key] !== undefined) migratedLimits[key] = legacy[key];
        }
        await writeFile(limitsPath, `${JSON.stringify(migratedLimits, null, 2)}\n`, 'utf8');
      }
      const settingsPath = join(globalDir, 'settings.json');
      if (!existsSync(settingsPath)) {
        await writeFile(settingsPath, `${JSON.stringify({ activeModelProfile: 'default' }, null, 2)}\n`, 'utf8');
      }
      importedFromLocal = true;
    }
  }

  if (!existsSync(compactPath)) {
    await writeFile(compactPath, `${JSON.stringify(compact, null, 2)}\n`, 'utf8');
  }
  if (!existsSync(limitsPath)) {
    await writeFile(limitsPath, EXAMPLE_LIMITS_TEXT, 'utf8');
  }
  if (!importedFromLocal && existingModels.length === 0) {
    await writeFile(
      join(globalDir, 'models', 'example.json'),
      EXAMPLE_MODEL_PROFILE_TEXT,
      'utf8',
    );
  }
  return { importedFromLocal };
}

export function checkModelCredentials(
  models: Record<string, ModelConfig>,
  env: NodeJS.ProcessEnv = process.env,
): { ready: boolean; missingEnv: string[] } {
  const missing = new Set<string>();
  for (const cfg of Object.values(models)) {
    if (cfg.apiKeyEnv && !cfg.apiKey && !env[cfg.apiKeyEnv]) {
      missing.add(cfg.apiKeyEnv);
    }
  }
  return { ready: missing.size === 0, missingEnv: [...missing] };
}

const PROFILE_KEYS = new Set([
  '$schema', 'name', 'description', 'defaultModel', 'models', 'meta',
  ...MODEL_DEFAULT_KEYS,
]);

export function parseModelProfileObject(
  id: string,
  raw: unknown,
  filePath: string,
  source: 'global' | 'project',
  env: NodeJS.ProcessEnv = process.env,
): ModelProfile {
  if (!isRecord(raw)) throw new Error('Model profile must be a JSON object');
  for (const key of Object.keys(raw)) {
    if (!PROFILE_KEYS.has(key)) throw new Error(`Unknown model profile key "${key}"`);
  }
  const modelsRaw = raw.models;
  const modelKeys = isRecord(modelsRaw) ? Object.keys(modelsRaw) : [];
  const defaultModel = typeof raw.defaultModel === 'string' && raw.defaultModel.trim()
    ? raw.defaultModel.trim()
    : modelKeys.length === 1
      ? modelKeys[0]!
      : '';
  if (!defaultModel) throw new Error('defaultModel must name a configured model alias');
  const models = validateModelsMap(applyModelDefaults(modelsRaw, raw), defaultModel);
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id;
  const description = typeof raw.description === 'string' && raw.description.trim() ? raw.description.trim() : undefined;
  if (raw.meta !== undefined && !isRecord(raw.meta)) throw new Error('meta must be a JSON object');
  const creds = checkModelCredentials(models, env);
  return {
    id,
    name,
    ...(description ? { description } : {}),
    source,
    filePath: resolve(filePath),
    defaultModel,
    models,
    ...(isRecord(raw.meta) ? { meta: raw.meta as JsonObject } : {}),
    ready: creds.ready,
    missingEnv: creds.missingEnv,
  };
}

async function scanModelsDir(
  dir: string,
  source: 'global' | 'project',
  env: NodeJS.ProcessEnv,
): Promise<{ profiles: ModelProfile[]; warnings: string[] }> {
  const profiles: ModelProfile[] = [];
  const warnings: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isFile() || !isJsonConfigFile(entry.name)) continue;
    const id = stripJsonConfigExt(entry.name);
    const full = join(dir, entry.name);
    try {
      const parsed: unknown = parseJsonc(await readFile(full, 'utf8'));
      profiles.push(parseModelProfileObject(id, parsed, full, source, env));
    } catch (err) {
      warnings.push(`Model profile skipped (${full}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { profiles, warnings };
}

export async function discoverModelProfiles(options: {
  globalDir: string;
  projectDir?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ profiles: ModelProfile[]; warnings: string[] }> {
  const env = options.env ?? process.env;
  const byId = new Map<string, ModelProfile>();
  const warnings: string[] = [];

  const g = await scanModelsDir(join(options.globalDir, 'models'), 'global', env);
  warnings.push(...g.warnings);
  for (const p of g.profiles) byId.set(p.id, p);

  if (options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir)) {
    const pr = await scanModelsDir(join(options.projectDir, 'models'), 'project', env);
    warnings.push(...pr.warnings);
    for (const p of pr.profiles) byId.set(p.id, p);
  }
  return { profiles: [...byId.values()], warnings };
}

export async function loadLimitsFile(filePath: string): Promise<ClawLimitsConfig> {
  const raw: unknown = parseJsonc(await readFile(resolve(filePath), 'utf8'));
  return parseLimitsConfig(raw);
}

export function mergeLimitsConfigs(layers: ReadonlyArray<ClawLimitsConfig | undefined>): ClawLimitsConfig {
  const merged: ClawLimitsConfig = { ...DEFAULT_LIMITS_TEMPLATE, limits: { ...DEFAULT_LIMITS_TEMPLATE.limits } };
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.limits) {
      const nextLimits = { ...merged.limits, ...layer.limits };
      if (layer.limits.maxTokens !== undefined && layer.limits.warnTokens === undefined) {
        nextLimits.warnTokens = layer.limits.maxTokens > 0 ? Math.floor(layer.limits.maxTokens * 0.8) : 0;
      }
      merged.limits = nextLimits;
    }
    for (const key of RUNTIME_EXEC_KEYS) {
      if (layer[key] !== undefined) merged[key] = layer[key];
    }
    if (layer.snapshot !== undefined) merged.snapshot = layer.snapshot;
    if (layer.snapshotExclude !== undefined) merged.snapshotExclude = [...layer.snapshotExclude];
  }
  return merged;
}

export async function loadMergedLimits(options: {
  globalDir: string;
  projectDir?: string;
}): Promise<{ limitsConfig: ClawLimitsConfig; warnings: string[]; targetFile: string }> {
  const warnings: string[] = [];
  const globalFile = join(options.globalDir, 'limits.json');
  const projectFile = options.projectDir ? join(options.projectDir, 'limits.json') : undefined;
  let globalLayer: ClawLimitsConfig | undefined;
  let projectLayer: ClawLimitsConfig | undefined;

  if (existsSync(globalFile)) {
    try { globalLayer = await loadLimitsFile(globalFile); } catch (err) {
      warnings.push(`Invalid ${globalFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (projectFile && resolve(projectFile) !== resolve(globalFile) && existsSync(projectFile)) {
    try { projectLayer = await loadLimitsFile(projectFile); } catch (err) {
      warnings.push(`Invalid ${projectFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const targetFile = projectLayer && projectFile ? projectFile : globalFile;
  return {
    limitsConfig: mergeLimitsConfigs([globalLayer, projectLayer]),
    warnings,
    targetFile,
  };
}

export async function saveLimitsPatch(filePath: string, patch: ClawLimitsConfig): Promise<ClawLimitsConfig> {
  let existing: ClawLimitsConfig | undefined;
  if (existsSync(filePath)) {
    existing = await loadLimitsFile(filePath).catch(() => undefined);
  }
  const updated = mergeLimitsConfigs([existing, patch]);
  await mkdir(resolve(filePath, '..'), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  return updated;
}

export async function loadMergedSettings(options: {
  globalDir: string;
  projectDir?: string;
}): Promise<{ settings: ClawSettings; activeProfileTargetDir: string }> {
  const globalRaw = await readJsonOptional(join(options.globalDir, 'settings.json'));
  const hasDistinctProject = Boolean(options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir));
  const projectRaw = hasDistinctProject ? await readJsonOptional(join(options.projectDir!, 'settings.json')) : undefined;

  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())).map(x => x.trim()) : [];

  const activeModelProfile = typeof projectRaw?.activeModelProfile === 'string' && projectRaw.activeModelProfile.trim()
    ? projectRaw.activeModelProfile.trim()
    : typeof globalRaw?.activeModelProfile === 'string' && globalRaw.activeModelProfile.trim()
      ? globalRaw.activeModelProfile.trim()
      : undefined;

  const promptFile = typeof projectRaw?.promptFile === 'string' && projectRaw.promptFile.trim()
    ? resolve(options.projectDir!, projectRaw.promptFile.trim())
    : typeof globalRaw?.promptFile === 'string' && globalRaw.promptFile.trim()
      ? resolve(options.globalDir, globalRaw.promptFile.trim())
      : undefined;

  const disabledPlugins = [...new Set([...strList(globalRaw?.disabledPlugins), ...strList(projectRaw?.disabledPlugins)])];
  const disabledMcp = [...new Set([...strList(globalRaw?.disabledMcp), ...strList(projectRaw?.disabledMcp)])];
  const disabledSkills = [...new Set([...strList(globalRaw?.disabledSkills), ...strList(projectRaw?.disabledSkills)])];

  return {
    settings: {
      ...(activeModelProfile ? { activeModelProfile } : {}),
      ...(promptFile ? { promptFile } : {}),
      disabledPlugins,
      disabledMcp,
      disabledSkills,
    },
    activeProfileTargetDir: typeof projectRaw?.activeModelProfile === 'string' && options.projectDir
      ? options.projectDir
      : options.globalDir,
  };
}

export async function saveSettingsPatch(targetDir: string, patch: Partial<ClawSettings>): Promise<void> {
  const file = join(targetDir, 'settings.json');
  const current = (await readJsonOptional(file)) ?? {};
  const next = { ...current, ...patch };
  await mkdir(targetDir, { recursive: true });
  await writeFile(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

const PLUGIN_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts']);

async function scanPluginsDir(
  dir: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
): Promise<DiscoveredPlugin[]> {
  const out: DiscoveredPlugin[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isFile()) {
      if (entry.name.endsWith('.d.ts') || /\.test\.[a-z]+$/i.test(entry.name)) continue;
      const ext = extname(entry.name).toLowerCase();
      if (!PLUGIN_EXTS.has(ext)) continue;
      const id = basename(entry.name, ext);
      out.push({ id, name: id, entryPath: resolve(full), source, enabled: !disabled.has(id) });
    } else if (entry.isDirectory()) {
      const resolved = await resolvePluginDirectoryEntry(full);
      if (!resolved.entry) continue;
      const id = entry.name;
      out.push({
        id,
        name: resolved.name ?? id,
        entryPath: resolved.entry,
        source,
        enabled: !disabled.has(id),
      });
    }
  }
  return out;
}

export async function discoverPlugins(options: {
  globalDir: string;
  projectDir?: string;
  disabledPlugins?: Iterable<string>;
}): Promise<DiscoveredPlugin[]> {
  const disabled = new Set(options.disabledPlugins ?? []);
  const byId = new Map<string, DiscoveredPlugin>();
  for (const p of await scanPluginsDir(join(options.globalDir, 'plugins'), 'global', disabled)) {
    byId.set(p.id, p);
  }
  if (options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir)) {
    for (const p of await scanPluginsDir(join(options.projectDir, 'plugins'), 'project', disabled)) {
      byId.set(p.id, p);
    }
  }
  return [...byId.values()];
}

function interpolateEnvString(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => env[varName] ?? '');
}

function interpolateMcpConfig(cfg: McpServerConfig, env: NodeJS.ProcessEnv): McpServerConfig {
  const next: McpServerConfig = { ...cfg };
  if (next.url) next.url = interpolateEnvString(next.url, env);
  if (next.cwd) next.cwd = interpolateEnvString(next.cwd, env);
  if (next.args) next.args = next.args.map(a => interpolateEnvString(a, env));
  if (next.env) {
    next.env = Object.fromEntries(Object.entries(next.env).map(([k, v]) => [k, interpolateEnvString(v, env)]));
  }
  if (next.headers) {
    next.headers = Object.fromEntries(Object.entries(next.headers).map(([k, v]) => [k, interpolateEnvString(v, env)]));
  }
  return next;
}

async function parseMcpFile(
  filePath: string,
  fallbackServerName: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  try {
    const parsed: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (!isRecord(parsed)) throw new Error('MCP config must be a JSON object');
    if (isRecord(parsed.mcpServers)) {
      for (const [srvName, rawSrv] of Object.entries(parsed.mcpServers)) {
        try {
          const validated = interpolateMcpConfig(validateMcpServerEntry(srvName, rawSrv), env);
          const enabled = validated.enabled !== false && !disabled.has(srvName);
          entries.push({ name: srvName, config: { ...validated, enabled }, source, filePath: resolve(filePath), enabled });
        } catch (err) {
          warnings.push(`MCP "${srvName}" skipped (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } else {
      const safeName = fallbackServerName.replace(/[^a-zA-Z0-9_-]/g, '_');
      const validated = interpolateMcpConfig(validateMcpServerEntry(safeName, parsed), env);
      const enabled = validated.enabled !== false && !disabled.has(safeName);
      entries.push({ name: safeName, config: { ...validated, enabled }, source, filePath: resolve(filePath), enabled });
    }
  } catch (err) {
    warnings.push(`MCP config skipped (${filePath}): ${err instanceof Error ? err.message : String(err)}`);
  }
  return { entries, warnings };
}

async function scanMcpLocation(
  rootDir: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
  env: NodeJS.ProcessEnv,
): Promise<{ entries: DiscoveredMcpEntry[]; warnings: string[] }> {
  const entries: DiscoveredMcpEntry[] = [];
  const warnings: string[] = [];
  const rootMcp = join(rootDir, 'mcp.json');
  if (existsSync(rootMcp)) {
    const res = await parseMcpFile(rootMcp, 'default', source, disabled, env);
    entries.push(...res.entries);
    warnings.push(...res.warnings);
  }
  const mcpSubdir = join(rootDir, 'mcp');
  const files = await readdir(mcpSubdir, { withFileTypes: true }).catch(() => []);
  files.sort((a, b) => a.name.localeCompare(b.name));
  for (const f of files) {
    if (!f.isFile() || !isJsonConfigFile(f.name)) continue;
    const base = stripJsonConfigExt(f.name);
    const res = await parseMcpFile(join(mcpSubdir, f.name), base, source, disabled, env);
    entries.push(...res.entries);
    warnings.push(...res.warnings);
  }
  return { entries, warnings };
}

export async function discoverMcpServers(options: {
  globalDir: string;
  projectDir?: string;
  disabledMcp?: Iterable<string>;
  env?: NodeJS.ProcessEnv;
}): Promise<{ servers: DiscoveredMcpEntry[]; warnings: string[] }> {
  const disabled = new Set(options.disabledMcp ?? []);
  const env = options.env ?? process.env;
  const byName = new Map<string, DiscoveredMcpEntry>();
  const warnings: string[] = [];

  const g = await scanMcpLocation(options.globalDir, 'global', disabled, env);
  warnings.push(...g.warnings);
  for (const s of g.entries) byName.set(s.name, s);

  if (options.projectDir && resolve(options.projectDir) !== resolve(options.globalDir)) {
    const pr = await scanMcpLocation(options.projectDir, 'project', disabled, env);
    warnings.push(...pr.warnings);
    for (const s of pr.entries) byName.set(s.name, s);
  }
  return { servers: [...byName.values()], warnings };
}

export interface DiscoveredEnvironment {
  globalDir: string;
  projectDir: string;
  settings: ClawSettings;
  activeProfileTargetDir: string;
  profiles: ModelProfile[];
  activeProfile?: ModelProfile;
  compact: Required<CompactConfig>;
  limitsConfig: ClawLimitsConfig;
  limitsTargetFile: string;
  plugins: DiscoveredPlugin[];
  mcpServers: DiscoveredMcpEntry[];
  skills: DiscoveredSkill[];
  warnings: string[];
}

export async function readCompactFile(file: string): Promise<CompactConfig> {
  if (!existsSync(file)) return {};
  try {
    return parseCompactConfig(parseJsonc(await readFile(file, 'utf8')));
  } catch (error) {
    throw new Error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function loadCompact(globalDir: string, projectDir: string): Promise<Required<CompactConfig>> {
  const merged = { ...DEFAULT_COMPACT };
  for (const dir of new Set([globalDir, projectDir])) {
    Object.assign(merged, await readCompactFile(join(dir, 'compact.json')));
  }
  return merged;
}

/** Discover the full dual-layer (`~/.clawminions` + `<workspace>/.clawminions`) environment. */
export async function loadClawEnvironment(options: {
  workspace: string;
  globalDir?: string;
  requestedProfileId?: string;
  scaffold?: boolean;
  env?: NodeJS.ProcessEnv;
}): Promise<DiscoveredEnvironment> {
  const env = options.env ?? process.env;
  const globalDir = options.globalDir ? resolve(options.globalDir) : getGlobalClawDir(env);
  const projectDir = getProjectClawDir(options.workspace);

  if (options.scaffold !== false) {
    await ensureClawHomeScaffold(globalDir, { importFromDir: options.workspace });
  }

  const { settings, activeProfileTargetDir } = await loadMergedSettings({ globalDir, projectDir });
  const [compact, modelsRes, limitsRes, plugins, mcpRes, skillsRes] = await Promise.all([
    loadCompact(globalDir, projectDir),
    discoverModelProfiles({ globalDir, projectDir, env }),
    loadMergedLimits({ globalDir, projectDir }),
    discoverPlugins({ globalDir, projectDir, disabledPlugins: settings.disabledPlugins }),
    discoverMcpServers({ globalDir, projectDir, disabledMcp: settings.disabledMcp, env }),
    discoverSkills({
      globalDir: join(globalDir, 'skills'),
      projectDir: join(projectDir, 'skills'),
      disabledSkills: settings.disabledSkills,
    }),
  ]);

  const wantedId = options.requestedProfileId?.trim() || settings.activeModelProfile;
  let activeProfile = wantedId
    ? modelsRes.profiles.find(p => p.id === wantedId || p.id.toLowerCase() === wantedId.toLowerCase())
    : undefined;
  if (!activeProfile) {
    activeProfile = modelsRes.profiles.find(p => p.ready && p.id !== 'example')
      ?? modelsRes.profiles.find(p => p.ready)
      ?? modelsRes.profiles[0];
  }

  return {
    globalDir,
    projectDir,
    settings,
    activeProfileTargetDir,
    profiles: modelsRes.profiles,
    activeProfile,
    compact,
    limitsConfig: limitsRes.limitsConfig,
    limitsTargetFile: limitsRes.targetFile,
    plugins,
    mcpServers: mcpRes.servers,
    skills: skillsRes.skills,
    warnings: [...modelsRes.warnings, ...limitsRes.warnings, ...mcpRes.warnings, ...skillsRes.warnings],
  };
}

async function readStateHeadMeta(statePath: string, fileSize: number): Promise<{ runId?: string; status?: string; goal?: string; totalTokens?: number } | undefined> {
  // Small state.json files are fast to parse directly; for large files (>256KB) read only the header bytes
  // because `runId`, `rootId`, `status`, and `goal` are always serialized before the bulky `minions` histories.
  if (fileSize <= 262_144) {
    const state = await readJsonOptional(statePath);
    if (!state) return undefined;
    const usage = isRecord(state.usage) ? state.usage : undefined;
    return {
      runId: typeof state.runId === 'string' ? state.runId : undefined,
      status: typeof state.status === 'string' ? state.status : undefined,
      goal: typeof state.goal === 'string' ? state.goal : undefined,
      totalTokens: typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined,
    };
  }
  const fh = await open(statePath, 'r').catch(() => undefined);
  if (!fh) return undefined;
  try {
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const head = buf.toString('utf8', 0, bytesRead);
    const extractStr = (key: string): string | undefined => {
      const m = head.match(new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`));
      if (!m?.[1]) return undefined;
      try { return JSON.parse(`"${m[1]}"`) as string; } catch { return m[1]; }
    };
    const status = extractStr('status');
    const goal = extractStr('goal');
    const runId = extractStr('runId');
    if (status || goal || runId) return { runId, status, goal };
  } finally {
    await fh.close().catch(() => {});
  }
  const fallback = await readJsonOptional(statePath);
  if (!fallback) return undefined;
  const usage = isRecord(fallback.usage) ? fallback.usage : undefined;
  return {
    runId: typeof fallback.runId === 'string' ? fallback.runId : undefined,
    status: typeof fallback.status === 'string' ? fallback.status : undefined,
    goal: typeof fallback.goal === 'string' ? fallback.goal : undefined,
    totalTokens: typeof usage?.totalTokens === 'number' ? usage.totalTokens : undefined,
  };
}

/** List recent `.claw/runs/<runId>` entries in a workspace for interactive `/resume`. */
export async function listRecentRuns(workspace: string, maxCount = 12): Promise<RecentRunSummary[]> {
  const runsRoot = join(resolve(workspace), '.claw', 'runs');
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter(e => e.isDirectory()).map(e => e.name).sort().reverse().slice(0, maxCount * 2);
  const inspected = await Promise.all(dirs.map(async (name): Promise<RecentRunSummary | null> => {
    const dir = join(runsRoot, name);
    const statePath = join(dir, 'state.json');
    const st = await stat(statePath).catch(() => undefined);
    if (!st || !st.isFile()) return null;
    const [meta, summary] = await Promise.all([
      readStateHeadMeta(statePath, st.size),
      readJsonOptional(join(dir, 'summary.json')),
    ]);
    if (!meta) return null;
    const summaryUsage = isRecord(summary?.usage) ? summary.usage : undefined;
    const totalTokens = typeof summaryUsage?.totalTokens === 'number'
      ? summaryUsage.totalTokens
      : (meta.totalTokens ?? 0);
    return {
      runId: meta.runId || name,
      directory: dir,
      status: meta.status || 'unknown',
      goal: (meta.goal ?? '').replace(/\s+/g, ' ').trim().slice(0, 80),
      updatedAt: st.mtime.toISOString(),
      totalTokens,
    };
  }));
  const out: RecentRunSummary[] = [];
  for (const item of inspected) {
    if (!item) continue;
    out.push(item);
    if (out.length >= maxCount) break;
  }
  return out;
}
