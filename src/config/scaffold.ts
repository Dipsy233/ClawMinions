import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEFAULT_COMPACT, type CompactConfig } from '../core/types/index.js';
import { AGENTS_FILENAME } from './agents-md.js';
import { EXAMPLE_LIMITS_TEXT, DEFAULT_LIMITS_TEMPLATE } from './limits.js';
import { isJsonConfigFile, isRecord, readJsonOptional } from './paths.js';
import { EXAMPLE_MODEL_PROFILE_TEXT } from './profiles.js';
import { MODEL_DEFAULT_KEYS, parseCompactConfig, RUNTIME_EXEC_KEYS } from './schema.js';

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
  const agentsPath = join(globalDir, AGENTS_FILENAME);
  if (!existsSync(agentsPath)) {
    await writeFile(agentsPath, '', 'utf8');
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

