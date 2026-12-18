import type { PluginConfigField, PluginConfigPayload, PluginConfigSchema } from '../../types/bridge';

export type PluginConfigScope = 'global' | 'project';

export interface PluginConfigFieldError {
  key: string;
  message: string;
}

export interface PluginConfigDraftState {
  /** Raw form values keyed by field.key. Numbers, string[] and json are kept as editable text/primitive values. */
  values: Record<string, unknown>;
}

/**
 * Pure helpers for schema-driven plugin configuration forms (zero React dependency for direct unit testing).
 */

export function serializeFieldDraftValue(field: PluginConfigField, raw: unknown): unknown {
  if (raw === undefined || raw === null) {
    if (field.type === 'boolean') return Boolean(field.default ?? false);
    if (field.type === 'multiselect') return Array.isArray(field.default) ? [...field.default.map(String)] : [];
    if (field.type === 'string[]') {
      return Array.isArray(field.default) ? field.default.map(String).join('\n') : '';
    }
    if (field.type === 'json') {
      if (field.default !== undefined) {
        try {
          return JSON.stringify(field.default, null, 2);
        } catch {
          return '';
        }
      }
      return '';
    }
    if (field.type === 'number') {
      return typeof field.default === 'number' && Number.isFinite(field.default) ? String(field.default) : '';
    }
    return field.default !== undefined && field.default !== null ? String(field.default) : '';
  }

  switch (field.type) {
    case 'boolean':
      return Boolean(raw);
    case 'number':
      return typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : String(raw);
    case 'multiselect':
      return Array.isArray(raw) ? raw.map(String) : [];
    case 'string[]':
      return Array.isArray(raw) ? raw.map(String).join('\n') : String(raw);
    case 'json':
      if (typeof raw === 'string') return raw;
      try {
        return JSON.stringify(raw, null, 2);
      } catch {
        return '';
      }
    case 'select':
    case 'string':
    default:
      return String(raw);
  }
}

export function buildScopeDraft(
  payload: PluginConfigPayload,
  scope: PluginConfigScope,
): Record<string, unknown> {
  const fields = payload.schema?.fields ?? [];
  const scopeRaw = scope === 'project' ? payload.project : payload.global;
  const fallbackRaw = scope === 'project'
    ? { ...payload.defaults, ...payload.global }
    : { ...payload.defaults };

  const out: Record<string, unknown> = {};
  for (const field of fields) {
    const sourceVal = Object.prototype.hasOwnProperty.call(scopeRaw, field.key)
      ? scopeRaw[field.key]
      : fallbackRaw[field.key];
    out[field.key] = serializeFieldDraftValue(field, sourceVal);
  }
  return out;
}

export function isScopeFieldOverridden(
  payload: PluginConfigPayload,
  scope: PluginConfigScope,
  key: string,
): boolean {
  const scopeRaw = scope === 'project' ? payload.project : payload.global;
  return Object.prototype.hasOwnProperty.call(scopeRaw, key);
}

export function parseFieldDraftValue(
  field: PluginConfigField,
  draftValue: unknown,
): { ok: true; value: unknown } | { ok: false; error: string } {
  switch (field.type) {
    case 'boolean':
      return { ok: true, value: Boolean(draftValue) };

    case 'number': {
      const text = String(draftValue ?? '').trim();
      if (!text) {
        if (field.required) return { ok: false, error: `${field.label} 不能为空` };
        return { ok: true, value: undefined };
      }
      const num = Number(text);
      if (!Number.isFinite(num)) {
        return { ok: false, error: `${field.label} 必须是有效数字` };
      }
      if (typeof field.min === 'number' && num < field.min) {
        return { ok: false, error: `${field.label} 不能小于 ${field.min}` };
      }
      if (typeof field.max === 'number' && num > field.max) {
        return { ok: false, error: `${field.label} 不能大于 ${field.max}` };
      }
      return { ok: true, value: num };
    }

    case 'select': {
      const text = String(draftValue ?? '').trim();
      if (!text) {
        if (field.required) return { ok: false, error: `请选择 ${field.label}` };
        return { ok: true, value: undefined };
      }
      if (field.options && field.options.length > 0 && !field.options.some((o) => o.value === text)) {
        return { ok: false, error: `${field.label} 的选项无效` };
      }
      return { ok: true, value: text };
    }

    case 'multiselect': {
      const list = Array.isArray(draftValue) ? draftValue.map(String).filter(Boolean) : [];
      if (field.required && list.length === 0) {
        return { ok: false, error: `请至少选择一个 ${field.label}` };
      }
      if (field.options && field.options.length > 0) {
        const allowed = new Set(field.options.map((o) => o.value));
        const invalid = list.find((item) => !allowed.has(item));
        if (invalid) return { ok: false, error: `${field.label} 包含无效选项：${invalid}` };
      }
      return { ok: true, value: list };
    }

    case 'string[]': {
      const list = Array.isArray(draftValue)
        ? draftValue.map((v) => String(v).trim()).filter(Boolean)
        : String(draftValue ?? '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean);
      if (field.required && list.length === 0) {
        return { ok: false, error: `${field.label} 至少需要填写一项` };
      }
      return { ok: true, value: list };
    }

    case 'json': {
      const text = String(draftValue ?? '').trim();
      if (!text) {
        if (field.required) return { ok: false, error: `${field.label} 不能为空` };
        return { ok: true, value: undefined };
      }
      try {
        return { ok: true, value: JSON.parse(text) };
      } catch {
        return { ok: false, error: `${field.label} 不是合法的 JSON 格式` };
      }
    }

    case 'string':
    default: {
      const text = String(draftValue ?? '');
      if (field.required && !text.trim()) {
        return { ok: false, error: `${field.label} 不能为空` };
      }
      return { ok: true, value: text };
    }
  }
}

export function validateAndSerializeDraft(
  schema: PluginConfigSchema | undefined,
  draft: Record<string, unknown>,
): { ok: true; values: Record<string, unknown> } | { ok: false; errors: PluginConfigFieldError[] } {
  const fields = schema?.fields ?? [];
  const errors: PluginConfigFieldError[] = [];
  const values: Record<string, unknown> = {};

  for (const field of fields) {
    const parsed = parseFieldDraftValue(field, draft[field.key]);
    if (!parsed.ok) {
      errors.push({ key: field.key, message: parsed.error });
    } else if (parsed.value !== undefined) {
      values[field.key] = parsed.value;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, values };
}

export function groupSchemaFields(
  schema: PluginConfigSchema | undefined,
): Array<{ group: string; fields: PluginConfigField[] }> {
  const fields = schema?.fields ?? [];
  const groups = new Map<string, PluginConfigField[]>();
  for (const field of fields) {
    const key = field.group?.trim() || '基础配置';
    const bucket = groups.get(key) ?? [];
    bucket.push(field);
    groups.set(key, bucket);
  }
  return Array.from(groups.entries()).map(([group, list]) => ({ group, fields: list }));
}

export function formatJsonDraftValue(
  raw: unknown,
): { ok: true; text: string; empty: boolean } | { ok: false; error: string } {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: true, text: '', empty: true };
  try {
    const parsed = JSON.parse(text);
    return { ok: true, text: JSON.stringify(parsed, null, 2), empty: false };
  } catch (err) {
    const detail = err instanceof Error ? err.message : '语法错误';
    return { ok: false, error: `JSON 语法错误：${detail}` };
  }
}

const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

export function validatePluginScaffoldId(raw: string): string | null {
  const id = raw.trim();
  if (!id) return '请输入插件 ID';
  if (!PLUGIN_ID_RE.test(id)) {
    return '插件 ID 需以小写字母或数字开头，仅可包含小写字母、数字、-、_（最多 64 字符）';
  }
  return null;
}
