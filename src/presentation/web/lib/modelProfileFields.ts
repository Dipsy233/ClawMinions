import { defaultBaseUrl, normalizeModelProtocol, type ModelProtocol } from '../../../shared/model-protocol.js';
import type { ModelAliasEntry } from './modelTypes';

export { defaultBaseUrl };

export function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface EndpointDraft {
  protocol: ModelProtocol;
  baseUrl: string;
  originalEndpoint?: Pick<ModelAliasEntry, 'protocol' | 'baseUrl'>;
}

/** A missing profile URL means each alias uses its own protocol's default. */
export function readEndpoint({ protocol, baseUrl }: ModelAliasEntry): EndpointDraft {
  const normalized = normalizeModelProtocol(protocol);
  return {
    protocol: normalized,
    baseUrl: baseUrl ?? defaultBaseUrl(normalized),
    originalEndpoint: { protocol, baseUrl },
  };
}

export function changeProtocol(prev: EndpointDraft, protocol: ModelProtocol) {
  const url = prev.baseUrl.trim();
  return {
    protocol,
    baseUrl: !url || url === defaultBaseUrl(prev.protocol) ? defaultBaseUrl(protocol) : prev.baseUrl,
  };
}

export function writeEndpoint({ protocol, baseUrl, originalEndpoint }: EndpointDraft) {
  const url = baseUrl.trim();
  if (!url) throw new Error('请填写接口地址 (Base URL)');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('接口地址必须是合法的 http:// 或 https:// URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('接口地址必须使用 http:// 或 https://');
  const savedProtocol = originalEndpoint && protocol === normalizeModelProtocol(originalEndpoint.protocol)
    ? originalEndpoint.protocol : protocol;
  const implicitUrl = originalEndpoint && originalEndpoint.baseUrl === undefined && url === defaultBaseUrl(protocol);
  return {
    ...(savedProtocol ? { protocol: savedProtocol } : {}),
    ...(implicitUrl ? {} : { baseUrl: url }),
  };
}

export interface AliasFields {
  model: string;
  contextWindowTokens: string;
  maxTokens: string;
  inherited?: Pick<ModelAliasEntry, 'model' | 'contextWindowTokens' | 'maxTokens'>;
}

/** Remember only inherited values: an explicit override equal to the default must survive. */
export function readAliasFields(entry: ModelAliasEntry, defaults: ModelAliasEntry): AliasFields {
  return {
    model: entry.model ?? defaults.model ?? '',
    contextWindowTokens: String(entry.contextWindowTokens ?? defaults.contextWindowTokens ?? ''),
    maxTokens: String(entry.maxTokens ?? defaults.maxTokens ?? ''),
    inherited: {
      model: entry.model === undefined ? defaults.model : undefined,
      contextWindowTokens: entry.contextWindowTokens === undefined ? defaults.contextWindowTokens : undefined,
      maxTokens: entry.maxTokens === undefined ? defaults.maxTokens : undefined,
    },
  };
}

export function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`"${raw}" 必须是大于 0 的整数`);
  }
  return n;
}

export function writeAliasFields(row: AliasFields & { alias: string }): ModelAliasEntry {
  const model = row.model.trim();
  if (!model) throw new Error(`别名 "${row.alias}" 尚未选择模型`);
  const entry: ModelAliasEntry = {};
  if (model !== row.inherited?.model) entry.model = model;
  for (const key of ['contextWindowTokens', 'maxTokens'] as const) {
    const value = parseOptionalInt(row[key]);
    if (value !== undefined && value !== row.inherited?.[key]) entry[key] = value;
  }
  return entry;
}
