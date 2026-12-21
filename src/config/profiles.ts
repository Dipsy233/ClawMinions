import { existsSync } from 'node:fs';
import { readdir, readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { JsonObject, ModelConfig } from '../core/types/index.js';
import { parseJsonc } from '../shared/jsonc.js';
import { isJsonConfigFile, isRecord, stripJsonConfigExt, writeFileAtomic, settingsTargetDir } from './paths.js';
import { applyModelDefaults, MODEL_DEFAULT_KEYS, validateModelsMap } from './schema.js';
import { readSettingsLayers, saveSettingsPatch } from './settings.js';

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

export const EXAMPLE_MODEL_PROFILE_TEXT = `{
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

  // 初始入口（orchestrator）默认使用的模型别名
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

/** Validate and normalize a model profile filename ID (rejects path separators and traversal). */
export function sanitizeModelProfileId(rawId: string): string {
  const raw = String(rawId ?? '').trim();
  if (!raw || raw.includes('/') || raw.includes('\\') || raw.includes('..')) {
    throw new Error('Invalid model profile id: path separators and traversal segments are forbidden');
  }
  const cleaned = raw
    .replace(/\.jsonc?$/i, '')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Model profile id must be non-empty and contain only letters, digits, CJK, ".", "_", or "-"');
  }
  return cleaned;
}

function resolveModelsDir(options: { globalDir: string; projectDir: string; scope: 'global' | 'project' }): string {
  const baseDir = resolve(settingsTargetDir(options, options.scope));
  return join(baseDir, 'models');
}

function assertInsideModelsDir(modelsDir: string, candidatePath: string): string {
  const root = resolve(modelsDir);
  const target = resolve(candidatePath);
  const rel = relative(root, target);
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.includes('/') || rel.includes('\\')) {
    throw new Error(`Model profile path escapes models directory: ${candidatePath}`);
  }
  return target;
}

/** Read and parse a raw JSON/JSONC model profile file from disk. */
export async function readModelProfileRaw(filePath: string): Promise<Record<string, unknown>> {
  const rawText = await readFile(resolve(filePath), 'utf8');
  const parsed: unknown = parseJsonc(rawText);
  if (!isRecord(parsed)) {
    throw new Error(`Model profile file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

function mergePreservedApiKeys(
  nextRaw: Record<string, unknown>,
  existingRaw: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone(nextRaw);
  const hasKey = (obj: Record<string, unknown>): boolean =>
    typeof obj.apiKey === 'string' && obj.apiKey.trim().length > 0;

  if (!hasKey(merged) && hasKey(existingRaw)) {
    merged.apiKey = existingRaw.apiKey;
  }
  if (isRecord(merged.models) && isRecord(existingRaw.models)) {
    for (const [alias, nextEntry] of Object.entries(merged.models)) {
      const prevEntry = existingRaw.models[alias];
      if (isRecord(nextEntry) && isRecord(prevEntry) && !hasKey(nextEntry) && hasKey(prevEntry)) {
        nextEntry.apiKey = prevEntry.apiKey;
      }
    }
  }
  return merged;
}

/** A rename/deletion follows only the selection stored beside the affected file. */
async function updateSelection(dir: string, previousId: string, nextId?: string): Promise<void> {
  const { global: layer } = await readSettingsLayers({ globalDir: dir });
  if (layer.activeModelProfile === previousId) await saveSettingsPatch(dir, { activeModelProfile: nextId });
}

export interface SaveModelProfileOptions {
  globalDir: string;
  projectDir: string;
  scope: 'global' | 'project';
  id: string;
  raw: Record<string, unknown>;
  keepExistingApiKey?: boolean;
  overwrite?: boolean;
  previousId?: string;
  previousScope?: 'global' | 'project';
}

/** Validate and atomically save a model profile JSON file under `<globalDir|projectDir>/models/<id>.json`. */
export async function saveModelProfileFile(
  options: SaveModelProfileOptions,
): Promise<{ filePath: string; id: string }> {
  if (!isRecord(options.raw)) {
    throw new Error('Model profile content must be a JSON object');
  }
  const scope = options.scope;
  const id = sanitizeModelProfileId(options.id);
  const modelsDir = resolveModelsDir({ globalDir: options.globalDir, projectDir: options.projectDir, scope });
  const targetFile = assertInsideModelsDir(modelsDir, join(modelsDir, `${id}.json`));
  const oldJsonc = assertInsideModelsDir(modelsDir, join(modelsDir, `${id}.jsonc`));

  const previousId = options.previousId?.trim() ? sanitizeModelProfileId(options.previousId) : undefined;
  if (options.overwrite === false && (existsSync(targetFile) || existsSync(oldJsonc))) {
    throw new Error(`Model profile "${id}" already exists`);
  }

  let payload: Record<string, unknown> = structuredClone(options.raw);

  if (options.keepExistingApiKey) {
    const existingCandidates: string[] = [];
    if (previousId) {
      const prevScope = options.previousScope ?? scope;
      const prevDir = resolveModelsDir({ globalDir: options.globalDir, projectDir: options.projectDir, scope: prevScope });
      existingCandidates.push(
        assertInsideModelsDir(prevDir, join(prevDir, `${previousId}.json`)),
        assertInsideModelsDir(prevDir, join(prevDir, `${previousId}.jsonc`)),
      );
    }
    existingCandidates.push(targetFile, oldJsonc);
    for (const candidate of existingCandidates) {
      if (!existsSync(candidate)) continue;
      const existing = await readModelProfileRaw(candidate).catch(() => undefined);
      if (existing) {
        payload = mergePreservedApiKeys(payload, existing);
        break;
      }
    }
  }

  // Validate strictly via ClawMinions' schema parser before touching disk.
  parseModelProfileObject(id, payload, targetFile, scope);

  await writeFileAtomic(targetFile, `${JSON.stringify(payload, null, 2)}\n`);

  if (existsSync(oldJsonc) && targetFile !== oldJsonc) {
    await unlink(oldJsonc);
  }

  // A cross-layer save creates a copy. Only a same-layer rename retires its source.
  if (previousId && previousId !== id && (options.previousScope ?? scope) === scope) {
    for (const ext of ['.json', '.jsonc']) {
      const prevPath = assertInsideModelsDir(modelsDir, join(modelsDir, `${previousId}${ext}`));
      if (relative(prevPath, targetFile) && existsSync(prevPath)) await unlink(prevPath);
    }
    await updateSelection(settingsTargetDir(options, scope), previousId, id);
  }

  return { filePath: targetFile, id };
}

export interface DeleteModelProfileOptions {
  globalDir: string;
  projectDir: string;
  scope: 'global' | 'project';
  id: string;
}

/** Delete a model profile JSON/JSONC file under `<globalDir|projectDir>/models/`. */
export async function deleteModelProfileFile(
  options: DeleteModelProfileOptions,
): Promise<{ deleted: boolean; filePath: string }> {
  const scope = options.scope;
  const id = sanitizeModelProfileId(options.id);
  const modelsDir = resolveModelsDir({ globalDir: options.globalDir, projectDir: options.projectDir, scope });
  const jsonFile = assertInsideModelsDir(modelsDir, join(modelsDir, `${id}.json`));
  const jsoncFile = assertInsideModelsDir(modelsDir, join(modelsDir, `${id}.jsonc`));
  let deleted = false;
  let primaryPath = jsonFile;
  for (const candidate of [jsonFile, jsoncFile]) {
    if (!existsSync(candidate)) continue;
    await unlink(candidate);
    if (!deleted) primaryPath = candidate;
    deleted = true;
  }
  if (deleted) await updateSelection(settingsTargetDir(options, scope), id);
  return { deleted, filePath: primaryPath };
}

