import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isRecord, readJsonOptional, settingsTargetDir, writeFileAtomic } from '../config/index.js';
import type {
  PluginConfigField,
  PluginConfigPayload,
  PluginConfigSchema,
  PluginScope,
} from './plugin-types.js';

export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const PLUGIN_CONFIGS_DIRNAME = 'plugin-configs';

/** Strictly validate a plugin id for filesystem storage / scaffolding (prevents path traversal). */
export function assertSafePluginId(pluginId: string): string {
  const trimmed = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!PLUGIN_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid plugin id "${pluginId}". Expected 1-64 lowercase ASCII letters, digits, "-" or "_" starting with an alphanumeric character.`,
    );
  }
  return trimmed;
}

/** Resolve safe storage filename for a plugin id (rejects path separators or traversal). */
function safeConfigStorageKey(pluginId: string): string {
  const trimmed = typeof pluginId === 'string' ? pluginId.trim() : '';
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new Error(`Unsafe plugin config id "${pluginId}"`);
  }
  const normalized = trimmed.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!normalized || normalized === '.' || normalized === '..') {
    throw new Error(`Unsafe plugin config id "${pluginId}"`);
  }
  return normalized;
}

export function getPluginConfigFilePath(baseDir: string, pluginId: string): string {
  const key = safeConfigStorageKey(pluginId);
  return resolve(baseDir, PLUGIN_CONFIGS_DIRNAME, `${key}.json`);
}

export function extractSchemaDefaults(schema?: PluginConfigSchema): Record<string, unknown> {
  const defaults: Record<string, unknown> = {};
  if (!schema) return defaults;
  for (const field of schema.fields) {
    if (field.default !== undefined) {
      defaults[field.key] = structuredClone(field.default);
    }
  }
  return defaults;
}

function validateFieldValue(field: PluginConfigField, value: unknown): unknown {
  const label = `Plugin config "${field.key}"`;
  switch (field.type) {
    case 'string': {
      if (typeof value !== 'string') throw new Error(`${label} must be a string`);
      return value;
    }
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new Error(`${label} must be a finite number`);
      }
      if (field.min !== undefined && value < field.min) {
        throw new Error(`${label} must be >= ${field.min}`);
      }
      if (field.max !== undefined && value > field.max) {
        throw new Error(`${label} must be <= ${field.max}`);
      }
      return value;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`);
      return value;
    }
    case 'select': {
      if (typeof value !== 'string') throw new Error(`${label} must be a string option`);
      if (field.options?.length && !field.options.some(o => o.value === value)) {
        const allowed = field.options.map(o => o.value).join(', ');
        throw new Error(`${label} must be one of: ${allowed}`);
      }
      return value;
    }
    case 'multiselect': {
      if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) {
        throw new Error(`${label} must be an array of strings`);
      }
      if (field.options?.length) {
        const allowedSet = new Set(field.options.map(o => o.value));
        for (const v of value) {
          if (!allowedSet.has(v)) {
            throw new Error(`${label} contains invalid option "${v}"`);
          }
        }
      }
      return [...new Set(value)];
    }
    case 'string[]': {
      if (!Array.isArray(value) || !value.every(v => typeof v === 'string')) {
        throw new Error(`${label} must be an array of strings`);
      }
      return [...value];
    }
    case 'json': {
      if (value === undefined) return undefined;
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        throw new Error(`${label} must be JSON-serializable`);
      }
    }
  }
}

export interface ValidatePluginConfigOptions {
  /** When true, missing required fields are permitted (e.g. saving a project override layer). */
  partial?: boolean;
  /** When true, preserve extra keys not declared in schema (defaults to false when schema is present). */
  allowUnknownKeys?: boolean;
}

/** Validate plugin configuration values against an optional declarative schema. */
export function validatePluginConfigValues(
  schema: PluginConfigSchema | undefined,
  rawValues: unknown,
  options: ValidatePluginConfigOptions = {},
): Record<string, unknown> {
  if (!isRecord(rawValues)) {
    throw new Error('Plugin config values must be a JSON object');
  }
  if (!schema) {
    try {
      return JSON.parse(JSON.stringify(rawValues)) as Record<string, unknown>;
    } catch {
      throw new Error('Plugin config values must be JSON-serializable');
    }
  }
  const byKey = new Map(schema.fields.map(f => [f.key, f]));
  const out: Record<string, unknown> = {};

  for (const [key, val] of Object.entries(rawValues)) {
    if (val === undefined) continue;
    const field = byKey.get(key);
    if (!field) {
      if (options.allowUnknownKeys) {
        out[key] = JSON.parse(JSON.stringify(val));
        continue;
      }
      throw new Error(`Unknown plugin config field "${key}"`);
    }
    out[key] = validateFieldValue(field, val);
  }

  if (!options.partial) {
    for (const field of schema.fields) {
      if (!field.required) continue;
      const val = out[field.key];
      const missing =
        val === undefined
        || val === null
        || (typeof val === 'string' && !val.trim())
        || (Array.isArray(val) && val.length === 0);
      if (missing) {
        throw new Error(`Plugin config "${field.key}" is required`);
      }
    }
  }

  return out;
}

/** Redact `secret: true` fields for safe diagnostics/logging/display. */
export function redactPluginConfigSecrets(
  schema: PluginConfigSchema | undefined,
  values: Record<string, unknown>,
): Record<string, unknown> {
  if (!schema) return structuredClone(values);
  const secretKeys = new Set(schema.fields.filter(f => f.secret).map(f => f.key));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (secretKeys.has(k) && v !== undefined && v !== null && v !== '') {
      out[k] = '••••••••';
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

export interface PluginConfigStoreDirs {
  globalDir?: string;
  projectDir?: string;
}

export async function readPluginConfigLayer(baseDir: string | undefined, pluginId: string): Promise<{
  values: Record<string, unknown>;
  filePath?: string;
  exists: boolean;
}> {
  if (!baseDir) return { values: {}, exists: false };
  const filePath = getPluginConfigFilePath(baseDir, pluginId);
  if (!existsSync(filePath)) return { values: {}, filePath, exists: false };
  const parsed = await readJsonOptional(filePath);
  return {
    values: parsed ? structuredClone(parsed) : {},
    filePath,
    exists: Boolean(parsed),
  };
}

/** Load merged plugin config layers (schema defaults + global + project). */
export async function loadPluginConfigPayload(options: {
  pluginId: string;
  schema?: PluginConfigSchema;
  globalDir?: string;
  projectDir?: string;
}): Promise<{
  payload: PluginConfigPayload;
  hasGlobalConfig: boolean;
  hasProjectConfig: boolean;
  warnings: string[];
}> {
  const { pluginId, schema, globalDir, projectDir } = options;
  const distinctProjectDir = projectDir && (!globalDir || resolve(projectDir) !== resolve(globalDir))
    ? projectDir
    : undefined;
  const [globalLayer, projectLayer] = await Promise.all([
    readPluginConfigLayer(globalDir, pluginId),
    readPluginConfigLayer(distinctProjectDir, pluginId),
  ]);

  const defaults = extractSchemaDefaults(schema);
  const warnings: string[] = [];

  const sanitizeLayer = (layerName: string, raw: Record<string, unknown>): Record<string, unknown> => {
    if (!schema) return structuredClone(raw);
    const clean: Record<string, unknown> = {};
    const byKey = new Map(schema.fields.map(f => [f.key, f]));
    for (const [key, val] of Object.entries(raw)) {
      const field = byKey.get(key);
      if (!field) continue;
      try {
        clean[key] = validateFieldValue(field, val);
      } catch (err) {
        warnings.push(`${layerName} config ignored (${err instanceof Error ? err.message : String(err)})`);
      }
    }
    return clean;
  };

  const globalValues = sanitizeLayer('global', globalLayer.values);
  const projectValues = sanitizeLayer('project', projectLayer.values);
  const effective: Record<string, unknown> = {
    ...defaults,
    ...globalValues,
    ...projectValues,
  };

  return {
    payload: {
      pluginId,
      ...(schema ? { schema: structuredClone(schema) } : {}),
      defaults,
      global: globalValues,
      project: projectValues,
      effective,
      ...(globalLayer.filePath ? { globalFile: globalLayer.filePath } : {}),
      ...(projectLayer.filePath ? { projectFile: projectLayer.filePath } : {}),
    },
    hasGlobalConfig: globalLayer.exists && Object.keys(globalValues).length > 0,
    hasProjectConfig: projectLayer.exists && Object.keys(projectValues).length > 0,
    warnings,
  };
}

/** Validate and persist plugin config for a given scope (`global` or `project`), or reset that scope layer. */
export async function savePluginConfigLayer(options: {
  pluginId: string;
  scope: PluginScope;
  values: Record<string, unknown>;
  schema?: PluginConfigSchema;
  globalDir?: string;
  projectDir?: string;
  reset?: boolean;
}): Promise<{
  payload: PluginConfigPayload;
  hasGlobalConfig: boolean;
  hasProjectConfig: boolean;
  warnings: string[];
}> {
  const { pluginId, scope, values, schema, globalDir, projectDir, reset } = options;
  if (scope !== 'global' && scope !== 'project') {
    throw new Error(`Invalid plugin config scope "${String(scope)}". Expected "global" or "project".`);
  }
  const targetDir = globalDir && projectDir ? settingsTargetDir({ globalDir, projectDir }, scope)
    : scope === 'global' ? globalDir : projectDir;
  if (!targetDir) {
    throw new Error(`Plugin configuration requires directory mode (${scope} directory unavailable)`);
  }
  const filePath = getPluginConfigFilePath(targetDir, pluginId);

  if (reset) {
    await rm(filePath, { force: true });
  } else {
    const validated = validatePluginConfigValues(schema, values, { partial: true });
    if (Object.keys(validated).length === 0) {
      await rm(filePath, { force: true });
    } else {
      await writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`);
    }
  }

  return loadPluginConfigPayload({ pluginId, schema, globalDir, projectDir });
}

export function getPluginConfigsDir(baseDir: string): string {
  return join(baseDir, PLUGIN_CONFIGS_DIRNAME);
}
