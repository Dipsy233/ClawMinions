import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
export type PluginConfigFieldType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'select'
  | 'multiselect'
  | 'string[]'
  | 'json';

export interface PluginConfigOption {
  label: string;
  value: string;
  description?: string;
}

export interface PluginConfigField {
  key: string;
  type: PluginConfigFieldType;
  label: string;
  description?: string;
  group?: string;
  placeholder?: string;
  default?: unknown;
  required?: boolean;
  secret?: boolean;
  min?: number;
  max?: number;
  step?: number;
  options?: PluginConfigOption[];
}

export interface PluginConfigSchema {
  title?: string;
  description?: string;
  fields: PluginConfigField[];
}
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const VALID_FIELD_TYPES = new Set<PluginConfigFieldType>([
  'string',
  'number',
  'boolean',
  'select',
  'multiselect',
  'string[]',
  'json',
]);

function normalizeAuthor(raw: unknown): string | undefined {
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (isRecord(raw) && typeof raw.name === 'string' && raw.name.trim()) return raw.name.trim();
  return undefined;
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = raw
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map(v => v.trim());
  return list.length ? [...new Set(list)] : undefined;
}

/** Parse and normalize an untrusted declarative `PluginConfigSchema` (from `package.json` or plugin manifest). */
export function normalizePluginConfigSchema(raw: unknown): PluginConfigSchema | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.fields)) return undefined;
  const fields: PluginConfigField[] = [];
  const seenKeys = new Set<string>();
  for (const item of raw.fields) {
    if (!isRecord(item)) continue;
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    const type = typeof item.type === 'string' ? item.type.trim() as PluginConfigFieldType : undefined;
    const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : key;
    if (!key || !type || !VALID_FIELD_TYPES.has(type) || seenKeys.has(key)) continue;
    seenKeys.add(key);

    let options: PluginConfigOption[] | undefined;
    if (Array.isArray(item.options)) {
      const parsedOpts: PluginConfigOption[] = [];
      for (const opt of item.options) {
        if (typeof opt === 'string' && opt.trim()) {
          const val = opt.trim();
          parsedOpts.push({ label: val, value: val });
        } else if (isRecord(opt) && typeof opt.value === 'string') {
          const val = opt.value;
          const optLabel = typeof opt.label === 'string' && opt.label.trim() ? opt.label.trim() : val;
          parsedOpts.push({
            label: optLabel,
            value: val,
            ...(typeof opt.description === 'string' && opt.description.trim()
              ? { description: opt.description.trim() }
              : {}),
          });
        }
      }
      if (parsedOpts.length) options = parsedOpts;
    }

    fields.push({
      key,
      type,
      label,
      ...(typeof item.description === 'string' && item.description.trim() ? { description: item.description.trim() } : {}),
      ...(typeof item.group === 'string' && item.group.trim() ? { group: item.group.trim() } : {}),
      ...(typeof item.placeholder === 'string' && item.placeholder.trim() ? { placeholder: item.placeholder.trim() } : {}),
      ...(item.default !== undefined ? { default: structuredClone(item.default) } : {}),
      ...(item.required === true ? { required: true } : {}),
      ...(item.secret === true ? { secret: true } : {}),
      ...(typeof item.min === 'number' && Number.isFinite(item.min) ? { min: item.min } : {}),
      ...(typeof item.max === 'number' && Number.isFinite(item.max) ? { max: item.max } : {}),
      ...(typeof item.step === 'number' && Number.isFinite(item.step) && item.step > 0 ? { step: item.step } : {}),
      ...(options ? { options } : {}),
    });
  }
  if (!fields.length) return undefined;
  return {
    ...(typeof raw.title === 'string' && raw.title.trim() ? { title: raw.title.trim() } : {}),
    ...(typeof raw.description === 'string' && raw.description.trim() ? { description: raw.description.trim() } : {}),
    fields,
  };
}

export interface ResolvedPluginDirectoryEntry {
  name?: string;
  entry?: string;
  version?: string;
  description?: string;
  author?: string;
  homepage?: string;
  tags?: string[];
  configSchema?: PluginConfigSchema;
}

/** Resolve the entry file and optional package/manifest metadata for a plugin directory (`package.json` or `index.*` / `plugin.*`). */
export async function resolvePluginDirectoryEntry(dir: string): Promise<ResolvedPluginDirectoryEntry> {
  let pkgJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'));
    if (isRecord(parsed)) pkgJson = parsed;
  } catch { /* optional package.json */ }
  const clawBlock = isRecord(pkgJson?.clawminions) ? pkgJson.clawminions : undefined;
  const declaredName = (typeof clawBlock?.name === 'string' && clawBlock.name.trim())
    ? clawBlock.name.trim()
    : (typeof pkgJson?.name === 'string' && pkgJson.name.trim() ? pkgJson.name.trim() : undefined);
  const version = (typeof clawBlock?.version === 'string' && clawBlock.version.trim())
    ? clawBlock.version.trim()
    : (typeof pkgJson?.version === 'string' && pkgJson.version.trim() ? pkgJson.version.trim() : undefined);
  const description = (typeof clawBlock?.description === 'string' && clawBlock.description.trim())
    ? clawBlock.description.trim()
    : (typeof pkgJson?.description === 'string' && pkgJson.description.trim() ? pkgJson.description.trim() : undefined);
  const author = normalizeAuthor(clawBlock?.author) ?? normalizeAuthor(pkgJson?.author);
  const homepage = (typeof clawBlock?.homepage === 'string' && clawBlock.homepage.trim())
    ? clawBlock.homepage.trim()
    : (typeof pkgJson?.homepage === 'string' && pkgJson.homepage.trim() ? pkgJson.homepage.trim() : undefined);
  const tags = normalizeStringList(clawBlock?.tags) ?? normalizeStringList(pkgJson?.keywords);
  const configSchema = normalizePluginConfigSchema(clawBlock?.configSchema);

  const meta: Omit<ResolvedPluginDirectoryEntry, 'entry'> = {
    ...(declaredName ? { name: declaredName } : {}),
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
    ...(homepage ? { homepage } : {}),
    ...(tags ? { tags } : {}),
    ...(configSchema ? { configSchema } : {}),
  };

  const relCandidates: string[] = [];
  if (typeof clawBlock?.plugin === 'string' && clawBlock.plugin.trim()) relCandidates.push(clawBlock.plugin.trim());
  if (typeof pkgJson?.main === 'string' && pkgJson.main.trim()) relCandidates.push(pkgJson.main.trim());
  relCandidates.push(
    'index.mjs', 'index.js', 'index.cjs', 'index.ts',
    'plugin.mjs', 'plugin.js', 'plugin.cjs', 'plugin.ts',
  );
  for (const rel of relCandidates) {
    const candidate = resolve(dir, rel);
    const st = await stat(candidate).catch(() => undefined);
    if (st?.isFile()) return { ...meta, entry: candidate };
  }
  return meta;
}
