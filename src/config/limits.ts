import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { writeFileAtomic } from './paths.js';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNTIME_LIMITS, defaultWarnTokens } from '../core/types/index.js';
import { parseJsonc } from '../shared/jsonc.js';
import { parseLimitsConfig, RUNTIME_EXEC_KEYS } from './schema.js';
import type { ClawLimitsConfig } from './types.js';

export const DEFAULT_LIMITS_TEMPLATE: ClawLimitsConfig = {
  limits: DEFAULT_RUNTIME_LIMITS,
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
  runsMaxCount: 0,
};

export const EXAMPLE_LIMITS_TEXT = `{
  // 规模与成本上限：0 表示不限制（默认），避免复杂任务中途被人为截断；测试或控费场景可按需设为正整数
  // Scale & cost caps: 0 = unlimited (default) so large tasks never cut off mid-flight; set positive integers when needed
  "limits": {
    "maxMinions": 0,
    "maxConcurrent": 5,
    "maxTurns": 0,
    "maxTokens": 0,
    // "warnTokens": 0,  // 省略时取 maxTokens 的 80%；0 关闭提醒 / omitted = 80%; 0 disables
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
  "snapshot": "noop",
  "runsMaxCount": 0
}
`;


export async function loadLimitsFile(filePath: string): Promise<ClawLimitsConfig> {
  const raw: unknown = parseJsonc(await readFile(resolve(filePath), 'utf8'));
  return parseLimitsConfig(raw);
}

export function mergeLimitsConfigs(layers: ReadonlyArray<ClawLimitsConfig | undefined>): ClawLimitsConfig {
  const merged: ClawLimitsConfig = {};
  for (const layer of [DEFAULT_LIMITS_TEMPLATE, ...layers]) {
    if (!layer) continue;
    if (layer.limits) {
      const nextLimits = { ...merged.limits, ...layer.limits };
      if (layer.limits.maxTokens !== undefined && layer.limits.warnTokens === undefined) {
        nextLimits.warnTokens = defaultWarnTokens(layer.limits.maxTokens);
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

export async function loadLimitsSettings({ globalDir, projectDir }: { globalDir: string; projectDir: string }) {
  const globalFile = join(globalDir, 'limits.json');
  const projectFile = join(projectDir, 'limits.json');
  const global = mergeLimitsConfigs([existsSync(globalFile) ? await loadLimitsFile(globalFile) : undefined]);
  const project = projectFile !== globalFile && existsSync(projectFile) ? await loadLimitsFile(projectFile) : {};
  return { globalFile, projectFile, global, project };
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

/** Merge only the target layer. Persisting defaults here would pin unrelated project settings. */
const LIMIT_UNSET_KEYS = ['maxMinions', 'maxConcurrent', 'maxTurns', 'maxTokens', 'maxDeadlockWakeups', 'warnTokens'] as const;
export const LIMITS_UNSET_PATHS = new Set([
  ...RUNTIME_EXEC_KEYS,
  'snapshot', 'snapshotExclude',
  ...LIMIT_UNSET_KEYS.map(key => `limits.${key}`),
]);

export async function saveLimitsPatch(
  filePath: string,
  patch: ClawLimitsConfig,
  reset = false,
  unset: readonly string[] = [],
): Promise<ClawLimitsConfig> {
  if (reset) {
    await rm(filePath, { force: true });
    return {};
  }
  if (unset.length) {
    for (const path of unset) {
      if (!LIMITS_UNSET_PATHS.has(path)) throw new Error(`Unknown limits unset path: ${path}`);
    }
  }
  const existing = existsSync(filePath) ? await loadLimitsFile(filePath) : undefined;
  // Merge raw fields only. A derived threshold would outlive an unset maxTokens.
  const parsed = parseLimitsConfig(patch);
  const updated = { ...existing, ...parsed };
  if (parsed.limits) updated.limits = { ...existing?.limits, ...parsed.limits };
  for (const path of unset) {
    if (path.startsWith('limits.')) {
      const key = path.slice('limits.'.length) as (typeof LIMIT_UNSET_KEYS)[number];
      if (updated.limits) delete updated.limits[key];
    } else if (path === 'snapshot') delete updated.snapshot;
    else if (path === 'snapshotExclude') delete updated.snapshotExclude;
    else delete updated[path as keyof ClawLimitsConfig];
  }
  if (updated.limits && !Object.keys(updated.limits).length) delete updated.limits;
  if (!Object.keys(updated).length) await rm(filePath, { force: true });
  else await writeFileAtomic(filePath, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

