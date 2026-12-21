import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { DEFAULT_COMPACT, type CompactConfig } from '../core/types/index.js';
import { parseJsonc } from '../shared/jsonc.js';
import { readJsonOptional, settingsTargetDir, writeFileAtomic } from './paths.js';
import { parseCompactConfig } from './schema.js';

export interface ClawSettings {
  activeModelProfile?: string;
  disabledPlugins?: string[];
  disabledMcp?: string[];
  disabledSkills?: string[];
  enabledPlugins?: string[];
  enabledMcp?: string[];
  enabledSkills?: string[];
  promptFile?: string;
}

const resourceFields = {
  plugin: ['enabledPlugins', 'disabledPlugins'],
  mcp: ['enabledMcp', 'disabledMcp'],
  skill: ['enabledSkills', 'disabledSkills'],
} as const;

type SettingsDirs = { globalDir: string; projectDir: string };

async function readSettingsLayer(file: string): Promise<ClawSettings> {
  const raw = await readJsonOptional(file);
  const layer: ClawSettings = {};
  for (const key of ['activeModelProfile', 'promptFile'] as const) {
    const value = raw?.[key];
    if (typeof value === 'string' && value.trim()) layer[key] = value.trim();
  }
  for (const key of Object.values(resourceFields).flat()) {
    const value = raw?.[key];
    if (Array.isArray(value)) layer[key] = value.filter((x): x is string => typeof x === 'string').map(x => x.trim()).filter(Boolean);
  }
  return layer;
}

export async function readSettingsLayers({ globalDir, projectDir }: { globalDir: string; projectDir?: string }) {
  const globalFile = join(globalDir, 'settings.json');
  const projectFile = join(projectDir ?? globalDir, 'settings.json');
  const global = await readSettingsLayer(globalFile);
  const project: ClawSettings = relative(globalFile, projectFile) ? await readSettingsLayer(projectFile) : {};
  return { globalFile, projectFile, global, project };
}

export function resourceFlags(layer: ClawSettings): Record<string, boolean> {
  const flags: Record<string, boolean> = {};
  for (const [kind, [enabled, disabled]] of Object.entries(resourceFields)) {
    for (const id of layer[enabled] ?? []) flags[`${kind}:${id}`] = true;
    for (const id of layer[disabled] ?? []) flags[`${kind}:${id}`] = false;
  }
  return flags;
}

export async function setResourceFlag(dirs: SettingsDirs, kind: keyof typeof resourceFields, id: string, value?: boolean, scope?: 'global' | 'project' | 'inherit') {
  if (!Object.hasOwn(resourceFields, kind) || !id.trim()) throw new Error('Invalid resource');
  const { global, project } = await readSettingsLayers(dirs);
  const key = `${kind}:${id}`;
  const projectValue = resourceFlags(project)[key];
  const target = scope === 'inherit' ? 'project' : scope ?? (projectValue !== undefined ? 'project' : 'global');
  const dir = settingsTargetDir(dirs, target);
  const layer = target === 'project' ? project : global;
  const [enabled, disabled] = resourceFields[kind];
  const on = new Set(layer[enabled]);
  const off = new Set(layer[disabled]);
  on.delete(id);
  off.delete(id);
  if (scope !== 'inherit') {
    const next = value ?? !(projectValue ?? resourceFlags(global)[key] ?? true);
    if (!next) off.add(id);
    else if (target === 'project') on.add(id);
  }
  await saveSettingsPatch(dir, { [enabled]: on.size ? [...on] : undefined, [disabled]: off.size ? [...off] : undefined });
  const { settings } = await loadMergedSettings(dirs);
  return { settings, enabled: !settings[disabled]?.includes(id) };
}

export async function loadMergedSettings(options: {
  globalDir: string;
  projectDir?: string;
}): Promise<{ settings: ClawSettings; activeProfileTargetDir: string }> {
  const { global, project } = await readSettingsLayers(options);
  const settings: ClawSettings = {};
  const active = project.activeModelProfile ?? global.activeModelProfile;
  if (active) settings.activeModelProfile = active;
  if (project.promptFile) settings.promptFile = resolve(options.projectDir!, project.promptFile);
  else if (global.promptFile) settings.promptFile = resolve(options.globalDir, global.promptFile);

  for (const [enabled, disabled] of Object.values(resourceFields)) {
    const ids = new Set(global[disabled]);
    for (const id of project[enabled] ?? []) ids.delete(id);
    for (const id of project[disabled] ?? []) ids.add(id);
    settings[disabled] = [...ids];
  }
  return { settings, activeProfileTargetDir: project.activeModelProfile ? options.projectDir! : options.globalDir };
}

export async function saveSettingsPatch(targetDir: string, patch: Partial<ClawSettings>): Promise<void> {
  const file = join(targetDir, 'settings.json');
  const current = await readJsonOptional(file);
  if (!current && existsSync(file)) throw new Error(`Unable to parse ${file}`);
  if (!current && Object.values(patch).every(value => value === undefined)) return;
  const next = { ...current, ...patch };
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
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

