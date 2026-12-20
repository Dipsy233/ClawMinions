import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseJsonc } from '../shared/jsonc.js';
import { parseLimitsConfig, RUNTIME_EXEC_KEYS } from './schema.js';
import type { ClawLimitsConfig } from './types.js';

export const DEFAULT_LIMITS_TEMPLATE: ClawLimitsConfig = {
  limits: {
    maxMinions: 0,
    maxConcurrent: 5,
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
  "snapshot": "noop",
  "runsMaxCount": 0
}
`;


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

