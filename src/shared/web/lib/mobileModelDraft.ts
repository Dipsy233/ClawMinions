import type {
  FetchedRemoteModel,
  ModelAliasEntry,
  ModelProfileInfo,
  ModelProtocol,
  RawModelProfileDocument,
  RawModelProfilePayload,
} from './modelTypes';

export const PROTOCOL_OPTIONS: ReadonlyArray<{ value: ModelProtocol; label: string; hint: string }> = [
  { value: 'openai-chat', label: 'OpenAI 兼容 (Chat)', hint: '/v1/chat/completions' },
  { value: 'openai-responses', label: 'OpenAI Responses', hint: '/v1/responses' },
  { value: 'anthropic-messages', label: 'Anthropic Claude', hint: '/v1/messages' },
  { value: 'google-gemini', label: 'Google Gemini', hint: '/v1beta/models' },
];

export type PreservedAliasFields = Omit<
  ModelAliasEntry,
  'model' | 'contextWindowTokens' | 'maxTokens' | 'hasApiKey'
>;

export type PreservedTopLevelFields = Record<string, unknown>;

export interface AliasRow {
  uid: string;
  alias: string;
  model: string;
  contextWindowTokens: string;
  maxTokens: string;
  preservedFields?: PreservedAliasFields;
}

export interface MobileProfileForm {
  editingId?: string;
  previousScope?: 'global' | 'project';
  hasExistingKey: boolean;
  id: string;
  name: string;
  scope: 'global' | 'project';
  protocol: ModelProtocol;
  baseUrl: string;
  keyMode: 'key' | 'env';
  apiKey: string;
  apiKeyEnv: string;
  defaultModel: string;
  aliases: AliasRow[];
  preservedTopLevel?: PreservedTopLevelFields;
}

const PRESERVED_ALIAS_KEYS: ReadonlyArray<keyof PreservedAliasFields> = [
  'protocol',
  'description',
  'baseUrl',
  'apiKey',
  'apiKeyEnv',
  'thinkingLevel',
  'thinkingField',
  'stream',
  'headers',
  'requestOptions',
  'inputCostPerMillion',
  'cachedInputCostPerMillion',
  'cacheWriteCostPerMillion',
  'outputCostPerMillion',
];

const MANAGED_TOP_LEVEL_KEYS = new Set([
  'name',
  'protocol',
  'baseUrl',
  'apiKey',
  'apiKeyEnv',
  'hasApiKey',
  'defaultModel',
  'models',
]);

const ALLOWED_PRESERVED_TOP_KEYS = new Set([
  '$schema',
  'description',
  'meta',
  'model',
  'contextWindowTokens',
  'maxTokens',
  'thinkingLevel',
  'thinkingField',
  'stream',
  'headers',
  'requestOptions',
  'inputCostPerMillion',
  'cachedInputCostPerMillion',
  'cacheWriteCostPerMillion',
  'outputCostPerMillion',
]);

let uidSeq = 1;

export function nextAliasUid(): string {
  return `a-${uidSeq++}`;
}

export function defaultBaseUrl(protocol: ModelProtocol): string {
  if (protocol === 'anthropic-messages') return 'https://api.anthropic.com/v1';
  if (protocol === 'google-gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  return 'https://api.openai.com/v1';
}

export function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function sourceLabel(source: ModelProfileInfo['source']): string {
  if (source === 'project') return '当前项目';
  if (source === 'config') return '启动参数';
  return '全局';
}

export function makeBlankForm(): MobileProfileForm {
  return {
    hasExistingKey: false,
    id: '',
    name: '',
    scope: 'global',
    protocol: 'openai-chat',
    baseUrl: defaultBaseUrl('openai-chat'),
    keyMode: 'key',
    apiKey: '',
    apiKeyEnv: '',
    defaultModel: 'default',
    aliases: [{ uid: nextAliasUid(), alias: 'default', model: '', contextWindowTokens: '', maxTokens: '' }],
  };
}

function extractPreservedAliasFields(entry: ModelAliasEntry | undefined): PreservedAliasFields | undefined {
  if (!entry || typeof entry !== 'object') return undefined;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(entry)) {
    if (['model', 'contextWindowTokens', 'maxTokens', 'hasApiKey'].includes(key)) continue;
    const val = (entry as Record<string, unknown>)[key];
    if (val !== undefined) {
      out[key] = typeof val === 'object' && val !== null ? structuredClone(val) : val;
    }
  }
  return Object.keys(out).length > 0 ? (out as PreservedAliasFields) : undefined;
}

function extractPreservedTopLevel(raw: RawModelProfileDocument): PreservedTopLevelFields | undefined {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (MANAGED_TOP_LEVEL_KEYS.has(key)) continue;
    if (val !== undefined) {
      out[key] = typeof val === 'object' && val !== null ? structuredClone(val) : val;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function fromRawProfile(payload: RawModelProfilePayload): MobileProfileForm {
  const raw = payload.raw ?? { defaultModel: 'default', models: {} };
  const rawModels = raw.models && typeof raw.models === 'object' ? raw.models : {};
  const entries = Object.entries(rawModels);
  const firstEntry = entries[0]?.[1];
  const rawProto = String(raw.protocol ?? firstEntry?.protocol ?? 'openai-chat') as ModelProtocol;
  const protocol: ModelProtocol = PROTOCOL_OPTIONS.some(p => p.value === rawProto) ? rawProto : 'openai-chat';
  const baseUrl = String(raw.baseUrl ?? firstEntry?.baseUrl ?? defaultBaseUrl(protocol));
  const hasTopEnv = Boolean(raw.apiKeyEnv);
  const hasAnyAliasEnv = entries.some(([, entry]) => Boolean(entry?.apiKeyEnv));
  const hasEnv = hasTopEnv || hasAnyAliasEnv;
  const hasKey = Boolean(
    payload.hasApiKey
    || raw.hasApiKey
    || raw.apiKey
    || entries.some(([, entry]) => Boolean(entry?.apiKey || entry?.hasApiKey)),
  );
  const topModelDefault = typeof raw.model === 'string' ? raw.model : '';
  const aliases: AliasRow[] = entries.length > 0
    ? entries.map(([alias, entry]) => ({
        uid: nextAliasUid(),
        alias,
        model: String(entry?.model ?? topModelDefault ?? ''),
        contextWindowTokens: entry?.contextWindowTokens ? String(entry.contextWindowTokens) : '',
        maxTokens: entry?.maxTokens ? String(entry.maxTokens) : '',
        preservedFields: extractPreservedAliasFields(entry),
      }))
    : [{ uid: nextAliasUid(), alias: raw.defaultModel || 'default', model: topModelDefault, contextWindowTokens: '', maxTokens: '' }];

  const preservedTopLevel = extractPreservedTopLevel(raw);

  return {
    editingId: payload.id,
    previousScope: payload.source === 'project' ? 'project' : 'global',
    hasExistingKey: hasKey,
    id: payload.id,
    name: String(raw.name || payload.id),
    scope: payload.source === 'project' ? 'project' : 'global',
    protocol,
    baseUrl,
    keyMode: hasTopEnv || (hasEnv && !hasKey) ? 'env' : 'key',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    apiKeyEnv: String(raw.apiKeyEnv ?? firstEntry?.apiKeyEnv ?? ''),
    defaultModel: raw.defaultModel || aliases[0]!.alias,
    aliases,
    ...(preservedTopLevel ? { preservedTopLevel } : {}),
  };
}

export const rawToForm = fromRawProfile;

export function applyRemoteModelToForm(prev: MobileProfileForm, remote: FetchedRemoteModel): MobileProfileForm {
  const next = prev.aliases.map(row => ({
    ...row,
    ...(row.preservedFields ? { preservedFields: structuredClone(row.preservedFields) } : {}),
  }));
  const empty = next.find(row => !row.model.trim());
  if (empty) {
    empty.model = remote.id;
    if (remote.contextWindowTokens && !empty.contextWindowTokens) {
      empty.contextWindowTokens = String(remote.contextWindowTokens);
    }
    if (remote.maxTokens && !empty.maxTokens) {
      empty.maxTokens = String(remote.maxTokens);
    }
  } else {
    const base = remote.id.split('/').pop()!.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 28) || 'model';
    const used = new Set(next.map(r => r.alias.trim()));
    let alias = base;
    let idx = 2;
    while (used.has(alias)) alias = `${base}-${idx++}`;
    next.push({
      uid: nextAliasUid(),
      alias,
      model: remote.id,
      contextWindowTokens: remote.contextWindowTokens ? String(remote.contextWindowTokens) : '',
      maxTokens: remote.maxTokens ? String(remote.maxTokens) : '',
    });
  }
  return {
    ...prev,
    aliases: next,
    defaultModel: next.some(r => r.alias === prev.defaultModel) ? prev.defaultModel : next[0]!.alias,
  };
}

export type BuildProfilePayloadResult =
  | {
      ok: true;
      id: string;
      payload: RawModelProfileDocument;
      keepExistingApiKey: boolean;
    }
  | {
      ok: false;
      error: string;
    };

export function buildProfilePayload(form: MobileProfileForm): BuildProfilePayloadResult {
  const id = (form.id.trim() || slugifyId(form.name)).trim();
  if (!id) {
    return { ok: false, error: '请填写配置名称或配置 ID' };
  }
  if (!form.baseUrl.trim()) {
    return { ok: false, error: '请填写 Base URL' };
  }
  try {
    const url = new URL(form.baseUrl.trim());
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol');
  } catch {
    return { ok: false, error: 'Base URL 必须是合法的 http:// 或 https:// 地址' };
  }

  const models: Record<string, ModelAliasEntry> = {};
  for (const row of form.aliases) {
    const alias = row.alias.trim();
    const modelId = row.model.trim();
    if (!alias) {
      return { ok: false, error: '存在空的模型别名，请填写或删除' };
    }
    if (!modelId) {
      return { ok: false, error: `别名 "${alias}" 尚未填写模型名称` };
    }
    if (models[alias]) {
      return { ok: false, error: `模型别名 "${alias}" 重复` };
    }
    const preserved = row.preservedFields ? structuredClone(row.preservedFields) : {};
    const entry: ModelAliasEntry = {
      ...preserved,
      model: modelId,
    };
    if (row.contextWindowTokens.trim()) {
      const n = Number(row.contextWindowTokens.trim());
      if (!Number.isSafeInteger(n) || n < 1) {
        return { ok: false, error: `别名 "${alias}" 的上下文窗口必须为正整数` };
      }
      entry.contextWindowTokens = n;
    }
    if (row.maxTokens.trim()) {
      const n = Number(row.maxTokens.trim());
      if (!Number.isSafeInteger(n) || n < 1) {
        return { ok: false, error: `别名 "${alias}" 的最大输出必须为正整数` };
      }
      entry.maxTokens = n;
    }
    models[alias] = entry;
  }

  const aliasKeys = Object.keys(models);
  if (aliasKeys.length === 0) {
    return { ok: false, error: '请至少添加一个模型别名' };
  }
  const defaultModel = aliasKeys.includes(form.defaultModel) ? form.defaultModel : aliasKeys[0]!;
  const keepExistingApiKey = Boolean(form.editingId && (
    (form.keyMode === 'key' && !form.apiKey.trim() && form.hasExistingKey)
    || form.hasExistingKey
  ));

  const preservedTop = form.preservedTopLevel ? structuredClone(form.preservedTopLevel) : {};
  const payload: RawModelProfileDocument = {
    ...preservedTop,
    name: form.name.trim() || id,
    protocol: form.protocol,
    baseUrl: form.baseUrl.trim(),
    ...(form.keyMode === 'key' && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
    ...(form.keyMode === 'env' && form.apiKeyEnv.trim() ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
    defaultModel,
    models,
  };

  return { ok: true, id, payload, keepExistingApiKey };
}
