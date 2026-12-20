interface SelectOption { value: string; label: string; hint?: string; badge?: string }
import type {
  ModelAliasEntry,
  ModelProtocol,
  RawModelProfileDocument,
} from './modelTypes';

/**
 * Model profile editor: protocol catalog, option tables, draft shapes and the
 * pure conversions between the persisted JSON document and the form draft.
 *
 * No React here — everything in this module is plain data or pure functions,
 * so the form logic can be unit-tested without rendering.
 */


export const PROTOCOL_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'openai-chat', label: 'OpenAI Chat', hint: '/v1/chat/completions · 兼容最广', badge: 'chat' },
  { value: 'openai-responses', label: 'OpenAI Responses', hint: '/v1/responses · 新一代 Responses 接口', badge: 'responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages', hint: '/v1/messages · Claude 原生协议', badge: 'claude' },
  { value: 'google-gemini', label: 'Google Gemini', hint: '/v1beta/models · Gemini 原生协议', badge: 'gemini' },
];

export const PROTOCOL_OVERRIDE_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: '', label: '继承全局接口格式', hint: '使用顶部设置的协议' },
  ...PROTOCOL_OPTIONS,
];

export const THINKING_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: '', label: '默认 / 关闭', hint: '不传递 thinkingLevel 字段' },
  { value: 'none', label: 'none', hint: '显式关闭深度思考' },
  { value: 'low', label: 'low', hint: '轻度推理，响应快' },
  { value: 'medium', label: 'medium', hint: '均衡推理与速度' },
  { value: 'high', label: 'high', hint: '深度推理，适合规划与复杂调试' },
  { value: 'xhigh', label: 'xhigh', hint: '最高推理预算（支持机型）' },
];

export const ALIAS_SUGGESTIONS: ReadonlyArray<SelectOption> = [
  { value: 'planner', label: 'planner', hint: '统筹规划与复杂任务（常作默认入口）' },
  { value: 'manager', label: 'manager', hint: '子团队协调与集成审查' },
  { value: 'worker', label: 'worker', hint: '高性价比执行与批量改动' },
  { value: 'default', label: 'default', hint: '通用单一模型别名' },
  { value: 'fast', label: 'fast', hint: '轻量快速模型' },
  { value: 'reasoner', label: 'reasoner', hint: '高强度深度推理' },
];

export const CONTEXT_PRESETS: ReadonlyArray<SelectOption> = [
  { value: '32768', label: '32K (32768)' },
  { value: '65536', label: '64K (65536)' },
  { value: '128000', label: '128K (128000)' },
  { value: '200000', label: '200K (200000)' },
  { value: '262144', label: '256K (262144)' },
  { value: '1000000', label: '1M (1000000)' },
];

export const MAX_TOKENS_PRESETS: ReadonlyArray<SelectOption> = [
  { value: '4096', label: '4K (4096)' },
  { value: '8192', label: '8K (8192)' },
  { value: '12288', label: '12K (12288)' },
  { value: '16384', label: '16K (16384)' },
  { value: '32768', label: '32K (32768)' },
  { value: '65536', label: '64K (65536)' },
  { value: '128000', label: '128K (128000)' },
];

export const FALLBACK_MODELS_BY_PROTOCOL: Record<string, ReadonlyArray<SelectOption>> = {
  'openai-chat': [
    { value: 'gpt-4.1', label: 'gpt-4.1', hint: 'OpenAI 旗舰通用' },
    { value: 'gpt-4.1-mini', label: 'gpt-4.1-mini', hint: 'OpenAI 高性价比' },
    { value: 'o4-mini', label: 'o4-mini', hint: 'OpenAI 推理' },
    { value: 'deepseek-chat', label: 'deepseek-chat', hint: 'DeepSeek 对话' },
    { value: 'deepseek-reasoner', label: 'deepseek-reasoner', hint: 'DeepSeek 推理' },
  ],
  'openai-responses': [
    { value: 'gpt-5', label: 'gpt-5', hint: 'OpenAI Responses' },
    { value: 'gpt-5-mini', label: 'gpt-5-mini', hint: 'OpenAI 轻量' },
    { value: 'o3', label: 'o3', hint: 'OpenAI 深度推理' },
    { value: 'o4-mini', label: 'o4-mini', hint: 'OpenAI 快速推理' },
  ],
  'anthropic-messages': [
    { value: 'claude-sonnet-4-5', label: 'claude-sonnet-4-5', hint: 'Anthropic 均衡编码' },
    { value: 'claude-opus-4-1', label: 'claude-opus-4-1', hint: 'Anthropic 旗舰推理' },
    { value: 'claude-haiku-4-5', label: 'claude-haiku-4-5', hint: 'Anthropic 快速轻量' },
  ],
  'google-gemini': [
    { value: 'gemini-2.5-pro', label: 'gemini-2.5-pro', hint: 'Gemini 旗舰推理' },
    { value: 'gemini-2.5-flash', label: 'gemini-2.5-flash', hint: 'Gemini 快速高性价比' },
  ],
};


export function defaultBaseUrl(protocol: string): string {
  if (protocol === 'anthropic-messages') return 'https://api.anthropic.com/v1';
  if (protocol === 'google-gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  return 'https://api.openai.com/v1';
}

export function protocolBadgeLabel(protocol?: string): string {
  switch (protocol) {
    case 'openai-responses':
      return 'Responses';
    case 'anthropic-messages':
      return 'Anthropic';
    case 'google-gemini':
      return 'Gemini';
    default:
      return 'OpenAI Chat';
  }
}

export function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function formatCompactK(n?: number): string {
  if (!n || n <= 0) return '';
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toPrecision(3))}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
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

export function parseOptionalFloat(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`"${raw}" 必须是非负数字`);
  }
  return n;
}

export function parseOptionalJsonObject(raw: string, label: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(`${label} JSON 格式无效：${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} 必须是 JSON 对象（{ ... }）`);
  }
  return parsed as Record<string, unknown>;
}

export function parseOptionalStringMap(raw: string, label: string): Record<string, string> | undefined {
  const obj = parseOptionalJsonObject(raw, label);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} 必须是字符串`);
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}


export interface AliasDraft {
  preservedFields?: Record<string, unknown>;
  uid: string;
  alias: string;
  model: string;
  description: string;
  thinkingLevel: string;
  contextWindowTokens: string;
  maxTokens: string;
  // Advanced per-alias overrides
  showAdvanced: boolean;
  protocol: string;
  baseUrl: string;
  keyMode: 'inherit' | 'key' | 'env';
  apiKey: string;
  apiKeyEnv: string;
  thinkingField: string;
  stream: '' | 'true' | 'false';
  inputCost: string;
  cachedCost: string;
  cacheWriteCost: string;
  outputCost: string;
  headersJson: string;
  requestOptionsJson: string;
}

export interface ProfileFormDraft {
  preservedFields?: Record<string, unknown>;
  mode: 'create' | 'edit';
  previousId?: string;
  previousScope?: 'global' | 'project';
  id: string;
  idTouched: boolean;
  name: string;
  description: string;
  scope: 'global' | 'project';
  protocol: ModelProtocol;
  baseUrl: string;
  keyMode: 'key' | 'env';
  apiKey: string;
  apiKeyEnv: string;
  defaultModel: string;
  aliases: AliasDraft[];
  // Global advanced defaults
  showAdvanced: boolean;
  stream: '' | 'true' | 'false';
  thinkingField: string;
  headersJson: string;
  requestOptionsJson: string;
  inputCost: string;
  cachedCost: string;
  cacheWriteCost: string;
  outputCost: string;
}

let uidCounter = 0;
const nextUid = () => `al_${++uidCounter}`;

export function makeEmptyAlias(partial: Partial<AliasDraft> = {}): AliasDraft {
  return {
    uid: nextUid(),
    alias: '',
    model: '',
    description: '',
    thinkingLevel: '',
    contextWindowTokens: '',
    maxTokens: '',
    showAdvanced: false,
    protocol: '',
    baseUrl: '',
    keyMode: 'inherit',
    apiKey: '',
    apiKeyEnv: '',
    thinkingField: '',
    stream: '',
    inputCost: '',
    cachedCost: '',
    cacheWriteCost: '',
    outputCost: '',
    headersJson: '',
    requestOptionsJson: '',
    ...partial,
  };
}

export function makeBlankForm(): ProfileFormDraft {
  const first = makeEmptyAlias({
    alias: 'default',
    model: '',
    description: '',
    thinkingLevel: '',
    contextWindowTokens: '262144',
    maxTokens: '128000',
  });
  return {
    mode: 'create',
    id: '',
    idTouched: false,
    name: '',
    description: '',
    scope: 'global',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    keyMode: 'key',
    apiKey: '',
    apiKeyEnv: '',
    defaultModel: 'default',
    aliases: [first],
    showAdvanced: false,
    stream: '',
    thinkingField: '',
    headersJson: '',
    requestOptionsJson: '',
    inputCost: '',
    cachedCost: '',
    cacheWriteCost: '',
    outputCost: '',
  };
}

export function rawToFormDraft(
  id: string,
  source: 'global' | 'project',
  raw: RawModelProfileDocument,
  asCopy = false,
): ProfileFormDraft {
  const protocol = (raw.protocol as ModelProtocol | undefined) || 'openai-chat';
  const hasTopEnv = Boolean(raw.apiKeyEnv && !raw.apiKey);
  const topModel = typeof raw.model === 'string' ? raw.model : '';
  const topThinking = typeof raw.thinkingLevel === 'string' ? raw.thinkingLevel : '';
  const topCtx = raw.contextWindowTokens !== undefined ? String(raw.contextWindowTokens) : '';
  const topMax = raw.maxTokens !== undefined ? String(raw.maxTokens) : '';

  const aliases: AliasDraft[] = Object.entries(raw.models ?? {}).map(([alias, cfg]) => {
    const keyMode: AliasDraft['keyMode'] = cfg.apiKey
      ? 'key'
      : cfg.apiKeyEnv
        ? 'env'
        : 'inherit';
    const hasAdv = Boolean(
      cfg.protocol ||
        cfg.baseUrl ||
        keyMode !== 'inherit' ||
        cfg.thinkingField ||
        cfg.stream !== undefined ||
        cfg.inputCostPerMillion !== undefined ||
        cfg.outputCostPerMillion !== undefined ||
        cfg.headers ||
        cfg.requestOptions,
    );
    return makeEmptyAlias({
      preservedFields: structuredClone(cfg) as Record<string, unknown>,
      alias,
      model: cfg.model ?? topModel,
      description: cfg.description ?? '',
      thinkingLevel: cfg.thinkingLevel ?? topThinking,
      contextWindowTokens: cfg.contextWindowTokens !== undefined ? String(cfg.contextWindowTokens) : topCtx,
      maxTokens: cfg.maxTokens !== undefined ? String(cfg.maxTokens) : topMax,
      showAdvanced: hasAdv,
      protocol: cfg.protocol ?? '',
      baseUrl: cfg.baseUrl ?? '',
      keyMode,
      apiKey: cfg.apiKey ?? '',
      apiKeyEnv: cfg.apiKeyEnv ?? '',
      thinkingField: cfg.thinkingField ?? '',
      stream: cfg.stream === true ? 'true' : cfg.stream === false ? 'false' : '',
      inputCost: cfg.inputCostPerMillion !== undefined ? String(cfg.inputCostPerMillion) : '',
      cachedCost: cfg.cachedInputCostPerMillion !== undefined ? String(cfg.cachedInputCostPerMillion) : '',
      cacheWriteCost: cfg.cacheWriteCostPerMillion !== undefined ? String(cfg.cacheWriteCostPerMillion) : '',
      outputCost: cfg.outputCostPerMillion !== undefined ? String(cfg.outputCostPerMillion) : '',
      headersJson: cfg.headers ? JSON.stringify(cfg.headers, null, 2) : '',
      requestOptionsJson: cfg.requestOptions ? JSON.stringify(cfg.requestOptions, null, 2) : '',
    });
  });

  if (aliases.length === 0) {
    aliases.push(makeEmptyAlias({ alias: raw.defaultModel || 'default' }));
  }

  // Infer top-level protocol/baseUrl/key if all stored inside first alias
  const firstEntry = Object.values(raw.models ?? {})[0];
  const resolvedProtocol = (raw.protocol || firstEntry?.protocol || 'openai-chat') as ModelProtocol;
  const resolvedBaseUrl = raw.baseUrl || firstEntry?.baseUrl || defaultBaseUrl(resolvedProtocol);
  const resolvedKeyMode = hasTopEnv
    ? 'env'
    : !raw.apiKey && firstEntry?.apiKeyEnv && !firstEntry?.apiKey
      ? 'env'
      : 'key';

  return {
    preservedFields: structuredClone(raw) as unknown as Record<string, unknown>,
    mode: asCopy ? 'create' : 'edit',
    previousId: asCopy ? undefined : id,
    previousScope: asCopy ? undefined : source,
    id: asCopy ? `${id}-copy` : id,
    idTouched: !asCopy,
    name: asCopy ? `${raw.name || id} (副本)` : raw.name || id,
    description: raw.description ?? '',
    scope: source,
    protocol: resolvedProtocol,
    baseUrl: resolvedBaseUrl,
    keyMode: resolvedKeyMode,
    apiKey: raw.apiKey ?? '',
    apiKeyEnv: raw.apiKeyEnv ?? '',
    defaultModel: raw.defaultModel || aliases[0]!.alias,
    aliases,
    showAdvanced: Boolean(
      raw.description ||
        raw.thinkingField ||
        raw.stream !== undefined ||
        raw.headers ||
        raw.requestOptions ||
        raw.inputCostPerMillion !== undefined ||
        raw.outputCostPerMillion !== undefined,
    ),
    stream: raw.stream === true ? 'true' : raw.stream === false ? 'false' : '',
    thinkingField: raw.thinkingField ?? '',
    headersJson: raw.headers ? JSON.stringify(raw.headers, null, 2) : '',
    requestOptionsJson: raw.requestOptions ? JSON.stringify(raw.requestOptions, null, 2) : '',
    inputCost: raw.inputCostPerMillion !== undefined ? String(raw.inputCostPerMillion) : '',
    cachedCost: raw.cachedInputCostPerMillion !== undefined ? String(raw.cachedInputCostPerMillion) : '',
    cacheWriteCost: raw.cacheWriteCostPerMillion !== undefined ? String(raw.cacheWriteCostPerMillion) : '',
    outputCost: raw.outputCostPerMillion !== undefined ? String(raw.outputCostPerMillion) : '',
  };
}

export function formDraftToPayload(draft: ProfileFormDraft): { id: string; payload: RawModelProfileDocument } {
  const id = (draft.id.trim() || slugifyId(draft.name)).trim();
  if (!id) throw new Error('请填写配置名称或配置 ID');
  const name = draft.name.trim() || id;
  if (!draft.baseUrl.trim()) throw new Error('请填写接口地址 (Base URL)');
  try {
    const u = new URL(draft.baseUrl.trim());
    if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
  } catch {
    throw new Error('接口地址必须是合法的 http:// 或 https:// URL');
  }
  if (draft.aliases.length === 0) throw new Error('请至少添加一个模型别名');

  const models: Record<string, ModelAliasEntry> = {};
  for (const row of draft.aliases) {
    const alias = row.alias.trim();
    if (!alias) throw new Error('存在空的模型别名，请填写或删除该行');
    if (models[alias]) throw new Error(`模型别名 "${alias}" 重复，请修改`);
    const modelId = row.model.trim();
    if (!modelId) throw new Error(`别名 "${alias}" 尚未选择模型`);

    const entry: ModelAliasEntry = { ...row.preservedFields, model: modelId };
    for (const key of ['description', 'thinkingLevel', 'contextWindowTokens', 'maxTokens', 'protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'thinkingField', 'stream', 'headers', 'requestOptions', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion', 'hasApiKey']) {
      delete (entry as Record<string, unknown>)[key];
    }
    if (row.description.trim()) entry.description = row.description.trim();
    if (row.thinkingLevel.trim()) entry.thinkingLevel = row.thinkingLevel.trim();
    const ctx = parseOptionalInt(row.contextWindowTokens);
    if (ctx !== undefined) entry.contextWindowTokens = ctx;
    const maxTok = parseOptionalInt(row.maxTokens);
    if (maxTok !== undefined) entry.maxTokens = maxTok;

    // Optional per-alias advanced overrides
    if (row.protocol.trim()) entry.protocol = row.protocol.trim();
    if (row.baseUrl.trim()) entry.baseUrl = row.baseUrl.trim();
    if (row.keyMode === 'key' && row.apiKey.trim()) entry.apiKey = row.apiKey.trim();
    if (row.keyMode === 'env' && row.apiKeyEnv.trim()) entry.apiKeyEnv = row.apiKeyEnv.trim();
    if (row.thinkingField.trim()) entry.thinkingField = row.thinkingField.trim();
    if (row.stream === 'true') entry.stream = true;
    else if (row.stream === 'false') entry.stream = false;
    const inCost = parseOptionalFloat(row.inputCost);
    if (inCost !== undefined) entry.inputCostPerMillion = inCost;
    const cachedCost = parseOptionalFloat(row.cachedCost);
    if (cachedCost !== undefined) entry.cachedInputCostPerMillion = cachedCost;
    const cwCost = parseOptionalFloat(row.cacheWriteCost);
    if (cwCost !== undefined) entry.cacheWriteCostPerMillion = cwCost;
    const outCost = parseOptionalFloat(row.outputCost);
    if (outCost !== undefined) entry.outputCostPerMillion = outCost;
    const h = parseOptionalStringMap(row.headersJson, `${alias} 自定义请求头`);
    if (h) entry.headers = h;
    const ro = parseOptionalJsonObject(row.requestOptionsJson, `${alias} 透传参数`);
    if (ro) entry.requestOptions = ro;

    models[alias] = entry;
  }

  const aliasNames = Object.keys(models);
  const defaultModel = aliasNames.includes(draft.defaultModel) ? draft.defaultModel : aliasNames[0]!;

  const preserved = { ...draft.preservedFields };
  for (const key of ['name', 'description', 'protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'hasApiKey', 'defaultModel', 'models', 'stream', 'thinkingField', 'headers', 'requestOptions', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion']) delete preserved[key];
  const payload: RawModelProfileDocument = {
    ...preserved,
    name,
    ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
    protocol: draft.protocol,
    baseUrl: draft.baseUrl.trim(),
    ...(draft.keyMode === 'key' && draft.apiKey.trim() ? { apiKey: draft.apiKey.trim() } : {}),
    ...(draft.keyMode === 'env' && draft.apiKeyEnv.trim() ? { apiKeyEnv: draft.apiKeyEnv.trim() } : {}),
    ...(draft.stream === 'true' ? { stream: true } : draft.stream === 'false' ? { stream: false } : {}),
    ...(draft.thinkingField.trim() ? { thinkingField: draft.thinkingField.trim() } : {}),
    defaultModel,
    models,
  };

  const gIn = parseOptionalFloat(draft.inputCost);
  if (gIn !== undefined) payload.inputCostPerMillion = gIn;
  const gCached = parseOptionalFloat(draft.cachedCost);
  if (gCached !== undefined) payload.cachedInputCostPerMillion = gCached;
  const gCw = parseOptionalFloat(draft.cacheWriteCost);
  if (gCw !== undefined) payload.cacheWriteCostPerMillion = gCw;
  const gOut = parseOptionalFloat(draft.outputCost);
  if (gOut !== undefined) payload.outputCostPerMillion = gOut;
  const gHeaders = parseOptionalStringMap(draft.headersJson, '全局请求头');
  if (gHeaders) payload.headers = gHeaders;
  const gReqOpts = parseOptionalJsonObject(draft.requestOptionsJson, '全局透传参数');
  if (gReqOpts) payload.requestOptions = gReqOpts;

  return { id, payload };
}
