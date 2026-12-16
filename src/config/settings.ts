import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DEFAULT_COMPACT, type CompactConfig } from '../core/types/index.js';
import { parseJsonc } from '../shared/jsonc.js';
import { readJsonOptional } from './paths.js';
import { parseCompactConfig } from './schema.js';

export interface ClawSettings {
  activeModelProfile?: string;
  disabledPlugins?: string[];
  disabledMcp?: string[];
  disabledSkills?: string[];
  promptFile?: string;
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

