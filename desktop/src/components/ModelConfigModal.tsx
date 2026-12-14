import React, { useEffect, useMemo, useState } from 'react';
import { Icon } from './Icons';
import { ComboboxInput, DropdownSelect, type SelectOption } from './FormSelects';
import { FetchedModelPickerDialog } from './FetchedModelPickerDialog';
import { transport } from '../lib/transport';
import type {
  FetchedRemoteModel,
  ModelAliasEntry,
  ModelProfileInfo,
  ModelProtocol,
  RawModelProfileDocument,
} from '../types/bridge';

const PROTOCOL_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: 'openai-chat', label: 'OpenAI Chat', hint: '/v1/chat/completions · 兼容最广', badge: 'chat' },
  { value: 'openai-responses', label: 'OpenAI Responses', hint: '/v1/responses · 新一代 Responses 接口', badge: 'responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages', hint: '/v1/messages · Claude 原生协议', badge: 'claude' },
  { value: 'google-gemini', label: 'Google Gemini', hint: '/v1beta/models · Gemini 原生协议', badge: 'gemini' },
];

const PROTOCOL_OVERRIDE_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: '', label: '继承全局接口格式', hint: '使用顶部设置的协议' },
  ...PROTOCOL_OPTIONS,
];

const THINKING_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: '', label: '默认 / 关闭', hint: '不传递 thinkingLevel 字段' },
  { value: 'none', label: 'none', hint: '显式关闭深度思考' },
  { value: 'low', label: 'low', hint: '轻度推理，响应快' },
  { value: 'medium', label: 'medium', hint: '均衡推理与速度' },
  { value: 'high', label: 'high', hint: '深度推理，适合规划与复杂调试' },
  { value: 'xhigh', label: 'xhigh', hint: '最高推理预算（支持机型）' },
];

const ALIAS_SUGGESTIONS: ReadonlyArray<SelectOption> = [
  { value: 'planner', label: 'planner', hint: '统筹规划与复杂任务（常作默认入口）' },
  { value: 'manager', label: 'manager', hint: '子团队协调与集成审查' },
  { value: 'worker', label: 'worker', hint: '高性价比执行与批量改动' },
  { value: 'default', label: 'default', hint: '通用单一模型别名' },
  { value: 'fast', label: 'fast', hint: '轻量快速模型' },
  { value: 'reasoner', label: 'reasoner', hint: '高强度深度推理' },
];

const CONTEXT_PRESETS: ReadonlyArray<SelectOption> = [
  { value: '32768', label: '32K (32768)' },
  { value: '65536', label: '64K (65536)' },
  { value: '128000', label: '128K (128000)' },
  { value: '131072', label: '128K (131072)' },
  { value: '200000', label: '200K (200000)' },
  { value: '262144', label: '256K (262144)' },
  { value: '1000000', label: '1M (1000000)' },
];

const MAX_TOKENS_PRESETS: ReadonlyArray<SelectOption> = [
  { value: '4096', label: '4K (4096)' },
  { value: '8192', label: '8K (8192)' },
  { value: '12288', label: '12K (12288)' },
  { value: '16384', label: '16K (16384)' },
  { value: '32768', label: '32K (32768)' },
  { value: '65536', label: '64K (65536)' },
];

const FALLBACK_MODELS_BY_PROTOCOL: Record<string, ReadonlyArray<SelectOption>> = {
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

function defaultBaseUrl(protocol: string): string {
  if (protocol === 'anthropic-messages') return 'https://api.anthropic.com/v1';
  if (protocol === 'google-gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  return 'https://api.openai.com/v1';
}

function protocolBadgeLabel(protocol?: string): string {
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

function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function formatCompactK(n?: number): string {
  if (!n || n <= 0) return '';
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toPrecision(3))}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(n);
}

function parseOptionalInt(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`"${raw}" 必须是大于 0 的整数`);
  }
  return n;
}

function parseOptionalFloat(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`"${raw}" 必须是非负数字`);
  }
  return n;
}

function parseOptionalJsonObject(raw: string, label: string): Record<string, unknown> | undefined {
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

function parseOptionalStringMap(raw: string, label: string): Record<string, string> | undefined {
  const obj = parseOptionalJsonObject(raw, label);
  if (!obj) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') throw new Error(`${label}.${k} 必须是字符串`);
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

interface AliasDraft {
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

interface ProfileFormDraft {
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

function makeEmptyAlias(partial: Partial<AliasDraft> = {}): AliasDraft {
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

function makeBlankForm(): ProfileFormDraft {
  const first = makeEmptyAlias({
    alias: 'default',
    model: '',
    description: '',
    thinkingLevel: '',
    contextWindowTokens: '128000',
    maxTokens: '16384',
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

function rawToFormDraft(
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

function formDraftToPayload(draft: ProfileFormDraft): { id: string; payload: RawModelProfileDocument } {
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

    const entry: ModelAliasEntry = { model: modelId };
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

  const payload: RawModelProfileDocument = {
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

export interface ModelConfigModalProps {
  open: boolean;
  profiles: ModelProfileInfo[];
  globalModelsDir: string;
  projectModelsDir: string;
  tauriAvailable: boolean;
  onClose: () => void;
  onSwitchProfile: (id: string) => Promise<void>;
  onReloadResources: () => Promise<void>;
  onNotify: (msg: string, err?: boolean) => void;
}

export function ModelConfigModal({
  open,
  profiles,
  globalModelsDir,
  projectModelsDir,
  tauriAvailable,
  onClose,
  onSwitchProfile,
  onReloadResources,
  onNotify,
}: ModelConfigModalProps) {
  const [subView, setSubView] = useState<'list' | 'form'>('list');
  const [draft, setDraft] = useState<ProfileFormDraft>(() => makeBlankForm());
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string>('');

  // Remote fetched models state
  const [fetchedModels, setFetchedModels] = useState<FetchedRemoteModel[]>([]);
  const [fetchedEndpoint, setFetchedEndpoint] = useState<string>('');
  const [fetchingModels, setFetchingModels] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setSubView('list');
      setConfirmDeleteId(null);
      setFormError('');
      setPickerOpen(false);
    }
  }, [open]);

  const modelSelectOptions = useMemo<ReadonlyArray<SelectOption<FetchedRemoteModel>>>(() => {
    if (fetchedModels.length > 0) {
      return fetchedModels.map((m) => {
        const capBits = [
          m.contextWindowTokens ? `ctx ${formatCompactK(m.contextWindowTokens)}` : '',
          m.maxTokens ? `out ${formatCompactK(m.maxTokens)}` : '',
        ].filter(Boolean);
        return {
          value: m.id,
          label: m.id,
          hint: [m.ownedBy, ...capBits].filter(Boolean).join(' · ') || undefined,
          badge: !m.isChat ? '非对话' : undefined,
          meta: m,
        };
      });
    }
    return (FALLBACK_MODELS_BY_PROTOCOL[draft.protocol] ?? FALLBACK_MODELS_BY_PROTOCOL['openai-chat']!) as ReadonlyArray<
      SelectOption<FetchedRemoteModel>
    >;
  }, [fetchedModels, draft.protocol]);

  if (!open) return null;

  const openCreateForm = () => {
    setDraft(makeBlankForm());
    setFetchedModels([]);
    setFetchedEndpoint('');
    setShowKey(false);
    setFormError('');
    setSubView('form');
  };

  const openEditForm = async (profile: ModelProfileInfo, asCopy = false) => {
    if (!tauriAvailable) {
      onNotify('编辑本机配置文件需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setBusy(true);
    setFormError('');
    try {
      const res = await transport.getModelProfileRaw(profile.id);
      const scope = res.source === 'project' ? 'project' : 'global';
      setDraft(rawToFormDraft(res.id, scope, res.raw, asCopy));
      setFetchedModels([]);
      setFetchedEndpoint('');
      setShowKey(false);
      setSubView('form');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const handleFetchModels = async (openDialogAfter = true) => {
    if (!tauriAvailable) {
      onNotify('拉取远端模型列表需要在 Tauri 桌面环境中运行', true);
      return;
    }
    if (!draft.baseUrl.trim()) {
      setFormError('请先填写接口地址 (Base URL) 再获取模型列表');
      return;
    }
    setFetchingModels(true);
    setFormError('');
    try {
      let parsedHeaders: Record<string, string> | undefined;
      try {
        parsedHeaders = parseOptionalStringMap(draft.headersJson, '全局请求头');
      } catch {
        parsedHeaders = undefined;
      }
      const res = await transport.fetchRemoteModels({
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.keyMode === 'key' ? draft.apiKey.trim() : undefined,
        apiKeyEnv: draft.keyMode === 'env' ? draft.apiKeyEnv.trim() : undefined,
        headers: parsedHeaders,
      });
      setFetchedModels(res.models);
      setFetchedEndpoint(res.endpointUsed);
      if (res.models.length === 0) {
        onNotify(`连接成功（${res.endpointUsed}），但上游未返回模型条目`, true);
      } else {
        onNotify(`已拉取 ${res.models.length} 个模型，可在下拉框直接选择`);
        if (openDialogAfter) setPickerOpen(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFormError(`获取模型列表失败：${msg}`);
    } finally {
      setFetchingModels(false);
    }
  };

  const handleApplyPickedModels = (picked: FetchedRemoteModel[]) => {
    setDraft((prev) => {
      const nextAliases = [...prev.aliases];
      const usedAliases = new Set(nextAliases.map((a) => a.alias.trim()).filter(Boolean));

      for (const m of picked) {
        // If there's an empty first alias row (model === ''), fill it first!
        const emptySlot = nextAliases.find((a) => !a.model.trim());
        if (emptySlot) {
          emptySlot.model = m.id;
          if (m.contextWindowTokens && !emptySlot.contextWindowTokens) {
            emptySlot.contextWindowTokens = String(m.contextWindowTokens);
          }
          if (m.maxTokens && !emptySlot.maxTokens) {
            emptySlot.maxTokens = String(m.maxTokens);
          }
          continue;
        }
        // Derive a concise unique alias from model id
        const baseAlias = m.id
          .split('/')
          .pop()!
          .replace(/[^a-zA-Z0-9._-]+/g, '-')
          .slice(0, 32);
        let candidate = baseAlias || 'model';
        let suffix = 2;
        while (usedAliases.has(candidate)) {
          candidate = `${baseAlias}-${suffix++}`;
        }
        usedAliases.add(candidate);
        nextAliases.push(
          makeEmptyAlias({
            alias: candidate,
            model: m.id,
            contextWindowTokens: m.contextWindowTokens ? String(m.contextWindowTokens) : '',
            maxTokens: m.maxTokens ? String(m.maxTokens) : '',
          }),
        );
      }

      const defaultStillValid = nextAliases.some((a) => a.alias.trim() === prev.defaultModel);
      return {
        ...prev,
        aliases: nextAliases,
        defaultModel: defaultStillValid ? prev.defaultModel : nextAliases[0]?.alias ?? 'default',
      };
    });
  };

  const handleSaveForm = async (activate: boolean) => {
    if (!tauriAvailable) {
      onNotify('保存本机配置文件需要在 Tauri 桌面环境中运行', true);
      return;
    }
    setFormError('');
    let built: { id: string; payload: RawModelProfileDocument };
    try {
      built = formDraftToPayload(draft);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
      return;
    }

    setBusy(true);
    try {
      await transport.saveModelProfile({
        id: built.id,
        scope: draft.scope,
        profile: built.payload,
        activate,
        previousId: draft.previousId,
        previousScope: draft.previousScope,
      });
      onNotify(activate ? `已保存并启用「${built.payload.name}」` : `已保存配置「${built.payload.name}」`);
      setSubView('list');
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async (id: string) => {
    setBusy(true);
    try {
      await transport.deleteModelProfile(id);
      setConfirmDeleteId(null);
      onNotify(`已删除配置 ${id}`);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusy(false);
    }
  };

  const updateAlias = (uid: string, patch: Partial<AliasDraft>) => {
    setDraft((prev) => {
      const next = prev.aliases.map((a) => (a.uid === uid ? { ...a, ...patch } : a));
      let nextDefault = prev.defaultModel;
      if (patch.alias !== undefined) {
        const oldRow = prev.aliases.find((a) => a.uid === uid);
        if (oldRow && oldRow.alias === prev.defaultModel) {
          nextDefault = patch.alias;
        }
      }
      return { ...prev, aliases: next, defaultModel: nextDefault };
    });
  };

  const removeAlias = (uid: string) => {
    setDraft((prev) => {
      if (prev.aliases.length <= 1) return prev;
      const next = prev.aliases.filter((a) => a.uid !== uid);
      const validDefault = next.some((a) => a.alias === prev.defaultModel)
        ? prev.defaultModel
        : next[0]!.alias;
      return { ...prev, aliases: next, defaultModel: validDefault };
    });
  };

  const handleProtocolChange = (nextProto: string) => {
    const proto = nextProto as ModelProtocol;
    setDraft((prev) => {
      const oldDefault = defaultBaseUrl(prev.protocol);
      const shouldSwapUrl = !prev.baseUrl.trim() || prev.baseUrl.trim() === oldDefault;
      return {
        ...prev,
        protocol: proto,
        baseUrl: shouldSwapUrl ? defaultBaseUrl(proto) : prev.baseUrl,
      };
    });
    setFetchedModels([]);
    setFetchedEndpoint('');
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card model-mgr-card" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="modal-head">
          {subView === 'form' && (
            <button
              type="button"
              className="icon-btn"
              onClick={() => {
                setSubView('list');
                setFormError('');
              }}
            >
              <Icon name="back" />
              <span>返回</span>
            </button>
          )}
          <strong>
            {subView === 'list'
              ? '模型配置管理'
              : draft.mode === 'create'
                ? '添加模型配置'
                : `编辑配置 · ${draft.name || draft.id}`}
          </strong>
          <span style={{ flex: 1 }} />
          {subView === 'list' ? (
            <>
              <button
                type="button"
                className="icon-btn"
                disabled={busy || !tauriAvailable}
                onClick={async () => {
                  setBusy(true);
                  try {
                    await onReloadResources();
                  } finally {
                    setBusy(false);
                  }
                }}
                title="重新读取本机 ~/.clawminions/models 与项目目录"
              >
                <Icon name="refresh" />
                <span>重新读取</span>
              </button>
              <button
                type="button"
                className="send-pill"
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                onClick={openCreateForm}
              >
                <Icon name="plus" />
                <span>添加配置</span>
              </button>
            </>
          ) : (
            <div className="scope-switch" title="配置保存目录">
              <button
                type="button"
                className={`scope-btn ${draft.scope === 'global' ? 'on' : ''}`}
                onClick={() => setDraft((p) => ({ ...p, scope: 'global' }))}
              >
                全局目录
              </button>
              <button
                type="button"
                className={`scope-btn ${draft.scope === 'project' ? 'on' : ''}`}
                onClick={() => setDraft((p) => ({ ...p, scope: 'project' }))}
              >
                当前项目
              </button>
            </div>
          )}
          <button type="button" className="icon-btn" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>

        {/* LIST VIEW */}
        {subView === 'list' && (
          <div className="modal-body model-mgr-body">
            {/* Local directory bar */}
            <div className="dir-banner">
              <div className="dir-item">
                <span className="dir-tag">全局</span>
                <span className="mono dir-path" title={globalModelsDir || '~/.clawminions/models'}>
                  {globalModelsDir || '~/.clawminions/models'}
                </span>
                {tauriAvailable && globalModelsDir && (
                  <button
                    type="button"
                    className="dir-open"
                    onClick={() => void transport.openPathExternal(globalModelsDir)}
                    title="在文件管理器中打开全局模型目录"
                  >
                    <Icon name="external" />
                  </button>
                )}
              </div>
              {projectModelsDir && (
                <div className="dir-item">
                  <span className="dir-tag">项目</span>
                  <span className="mono dir-path" title={projectModelsDir}>
                    {projectModelsDir}
                  </span>
                </div>
              )}
            </div>

            {profiles.length === 0 ? (
              <div className="empty-profiles">
                <div className="y mono" style={{ fontSize: 18 }}>
                  ◕ᴗ◕
                </div>
                <div style={{ fontWeight: 600 }}>本机目录尚无可用模型配置</div>
                <div className="mu" style={{ fontSize: 12.5 }}>
                  点击右上角「添加配置」创建你的第一份模型方案，将自动保存到本地 <code>models/</code> 目录。
                </div>
                <button type="button" className="send-pill" onClick={openCreateForm}>
                  + 立即添加配置
                </button>
              </div>
            ) : (
              <div className="profile-grid">
                {profiles.map((p) => {
                  const firstCfg = p.models ? Object.values(p.models)[0] : undefined;
                  const hostSummary = (() => {
                    if (!firstCfg?.baseUrl) return '';
                    try {
                      return new URL(firstCfg.baseUrl).host;
                    } catch {
                      return firstCfg.baseUrl;
                    }
                  })();
                  const isDeleting = confirmDeleteId === p.id;

                  return (
                    <div key={`${p.source}-${p.id}`} className={`pcard ${p.active ? 'active' : ''}`}>
                      <div className="pcard-top">
                        <div className="pcard-title-row">
                          <strong className="pcard-name">{p.name}</strong>
                          <span className="tagv">{p.source === 'global' ? '全局' : p.source === 'project' ? '项目' : '单文件'}</span>
                          <span className="tagv b2">{protocolBadgeLabel(firstCfg?.protocol)}</span>
                        </div>
                        <div className="pcard-status">
                          {p.active ? (
                            <span className="pcard-pill on">✓ 使用中</span>
                          ) : p.ready ? (
                            <span className="pcard-pill ok">就绪</span>
                          ) : (
                            <span className="pcard-pill warn" title={`缺少环境变量：${p.missingEnv.join(', ')}`}>
                              缺 Key
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="pcard-sub mono">
                        <span>{p.id}.json</span>
                        {hostSummary && <span>· {hostSummary}</span>}
                        {!p.ready && p.missingEnv.length > 0 && (
                          <span className="o">· 缺 {p.missingEnv.join(', ')}</span>
                        )}
                      </div>

                      {p.description && <div className="pcard-desc">{p.description}</div>}

                      <div className="pcard-aliases">
                        {p.aliases.map((alias) => {
                          const cfg = p.models?.[alias];
                          const isDef = alias === p.defaultModel;
                          return (
                            <span key={alias} className={`alias-chip ${isDef ? 'def' : ''}`}>
                              {isDef && <span className="y">★</span>}
                              <b>{alias}</b>
                              {cfg?.model && <span className="mu">{cfg.model}</span>}
                              {cfg?.thinkingLevel && <span className="b2">{cfg.thinkingLevel}</span>}
                            </span>
                          );
                        })}
                      </div>

                      <div className="pcard-actions">
                        {!p.active ? (
                          <button
                            type="button"
                            className="send-pill"
                            style={{ padding: '4px 11px', fontSize: 12 }}
                            disabled={busy}
                            onClick={async () => {
                              setBusy(true);
                              try {
                                await onSwitchProfile(p.id);
                              } finally {
                                setBusy(false);
                              }
                            }}
                          >
                            启用此配置
                          </button>
                        ) : (
                          <span className="y mono" style={{ fontSize: 11.5 }}>
                            当前会话生效中
                          </span>
                        )}

                        <span style={{ flex: 1 }} />

                        {p.source !== 'config' && (
                          <>
                            <button
                              type="button"
                              className="icon-btn"
                              disabled={busy}
                              onClick={() => void openEditForm(p, false)}
                              title="编辑配置"
                            >
                              <Icon name="edit" />
                              <span>编辑</span>
                            </button>
                            <button
                              type="button"
                              className="icon-btn"
                              disabled={busy}
                              onClick={() => void openEditForm(p, true)}
                              title="复制为新配置"
                            >
                              <Icon name="copy" />
                            </button>
                            {isDeleting ? (
                              <button
                                type="button"
                                className="stop-pill"
                                disabled={busy}
                                onClick={() => void handleDeleteProfile(p.id)}
                              >
                                确认删除
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="icon-btn"
                                disabled={busy}
                                onClick={() => setConfirmDeleteId(p.id)}
                                title="删除配置文件"
                              >
                                <Icon name="trash" />
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* ADD / EDIT FORM VIEW */}
        {subView === 'form' && (
          <>
            <div className="modal-body model-form-body">
              {formError && <div className="form-err">{formError}</div>}

              {/* Section 1: Basic Connection */}
              <div className="fsec">
                <div className="fsec-head">
                  <strong>基础连接</strong>
                  <span className="d mono" style={{ fontSize: 11.5 }}>
                    所有模型别名默认继承此处的接口与凭证
                  </span>
                </div>

                <div className="fgrid-2">
                  <div className="ffield">
                    <label>
                      配置名称 <span className="r">*</span>
                    </label>
                    <input
                      className="finput"
                      value={draft.name}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDraft((p) => ({
                          ...p,
                          name: val,
                          id: p.idTouched ? p.id : slugifyId(val),
                        }));
                      }}
                      placeholder="例如：OpenAI 主力 / DeepSeek / 自建中转"
                    />
                  </div>

                  <div className="ffield">
                    <label>配置文件名 (ID)</label>
                    <div className="finput-suffix">
                      <input
                        className="finput mono"
                        value={draft.id}
                        onChange={(e) => setDraft((p) => ({ ...p, id: e.target.value, idTouched: true }))}
                        placeholder="自动随名称生成"
                      />
                      <span className="d mono">.json</span>
                    </div>
                  </div>
                </div>

                <div className="fgrid-2">
                  <div className="ffield">
                    <label>接口格式 (Protocol)</label>
                    <DropdownSelect
                      value={draft.protocol}
                      options={PROTOCOL_OPTIONS}
                      onChange={handleProtocolChange}
                    />
                  </div>

                  <div className="ffield">
                    <label>
                      接口地址 (Base URL) <span className="r">*</span>
                    </label>
                    <input
                      className="finput mono"
                      value={draft.baseUrl}
                      onChange={(e) => setDraft((p) => ({ ...p, baseUrl: e.target.value }))}
                      placeholder={defaultBaseUrl(draft.protocol)}
                    />
                  </div>
                </div>

                <div className="ffield">
                  <div className="flabel-row">
                    <label>API Key 凭证</label>
                    <div className="mini-tabs">
                      <button
                        type="button"
                        className={`mini-tab ${draft.keyMode === 'key' ? 'on' : ''}`}
                        onClick={() => setDraft((p) => ({ ...p, keyMode: 'key' }))}
                      >
                        直接填写 Key
                      </button>
                      <button
                        type="button"
                        className={`mini-tab ${draft.keyMode === 'env' ? 'on' : ''}`}
                        onClick={() => setDraft((p) => ({ ...p, keyMode: 'env' }))}
                      >
                        引用环境变量
                      </button>
                    </div>
                  </div>

                  {draft.keyMode === 'key' ? (
                    <div className="key-row">
                      <div className="key-box">
                        <input
                          className="finput mono"
                          type={showKey ? 'text' : 'password'}
                          value={draft.apiKey}
                          onChange={(e) => setDraft((p) => ({ ...p, apiKey: e.target.value }))}
                          placeholder="sk-...（仅保存于本机目录，不会上传）"
                          autoComplete="off"
                          spellCheck={false}
                        />
                        {draft.apiKey && (
                          <button
                            type="button"
                            className="key-icon"
                            onClick={() => setShowKey((v) => !v)}
                            title={showKey ? '隐藏 Key' : '显示明文'}
                          >
                            <Icon name={showKey ? 'eyeOff' : 'eye'} />
                          </button>
                        )}
                      </div>
                      <button
                        type="button"
                        className="fetch-btn"
                        disabled={fetchingModels || !draft.baseUrl.trim()}
                        onClick={() => void handleFetchModels(true)}
                        title="请求上游 /models 获取可用模型下拉列表"
                      >
                        <Icon name={fetchingModels ? 'refresh' : 'download'} />
                        <span>
                          {fetchingModels
                            ? '获取中…'
                            : fetchedModels.length > 0
                              ? `模型列表 (${fetchedModels.length})`
                              : '获取模型列表'}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <div className="key-row">
                      <input
                        className="finput mono"
                        value={draft.apiKeyEnv}
                        onChange={(e) => setDraft((p) => ({ ...p, apiKeyEnv: e.target.value }))}
                        placeholder="例如：OPENAI_API_KEY / ANTHROPIC_API_KEY"
                      />
                      <button
                        type="button"
                        className="fetch-btn"
                        disabled={fetchingModels || !draft.baseUrl.trim()}
                        onClick={() => void handleFetchModels(true)}
                      >
                        <Icon name={fetchingModels ? 'refresh' : 'download'} />
                        <span>
                          {fetchingModels
                            ? '获取中…'
                            : fetchedModels.length > 0
                              ? `模型列表 (${fetchedModels.length})`
                              : '获取模型列表'}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Section 2: Model Aliases */}
              <div className="fsec">
                <div className="fsec-head">
                  <strong>模型别名配置 · {draft.aliases.length}</strong>
                  <span style={{ flex: 1 }} />
                  {fetchedModels.length > 0 && (
                    <button
                      type="button"
                      className="pill-btn on"
                      onClick={() => setPickerOpen(true)}
                    >
                      批量勾选 ({fetchedModels.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="pill-btn on"
                    onClick={() =>
                      setDraft((p) => ({
                        ...p,
                        aliases: [...p.aliases, makeEmptyAlias()],
                      }))
                    }
                  >
                    <Icon name="plus" />
                    <span>添加别名</span>
                  </button>
                </div>

                <div className="alias-list">
                  {draft.aliases.map((row, idx) => {
                    const isDef = row.alias.trim() && row.alias.trim() === draft.defaultModel;
                    return (
                      <div key={row.uid} className={`acard ${isDef ? 'def' : ''}`}>
                        <div className="acard-head">
                          <span className="mono d" style={{ fontSize: 11.5 }}>
                            #{idx + 1}
                          </span>
                          <button
                            type="button"
                            className={`star-btn ${isDef ? 'on' : ''}`}
                            onClick={() => {
                              if (row.alias.trim()) {
                                setDraft((p) => ({ ...p, defaultModel: row.alias.trim() }));
                              }
                            }}
                            title="设为默认入口模型 (defaultModel)"
                          >
                            <Icon name="star" />
                            <span>{isDef ? '默认入口' : '设为默认'}</span>
                          </button>
                          <span style={{ flex: 1 }} />
                          <button
                            type="button"
                            className="pill-btn"
                            onClick={() => updateAlias(row.uid, { showAdvanced: !row.showAdvanced })}
                          >
                            <Icon name={row.showAdvanced ? 'up' : 'down'} />
                            <span>高级覆盖</span>
                          </button>
                          {draft.aliases.length > 1 && (
                            <button
                              type="button"
                              className="icon-btn"
                              onClick={() => removeAlias(row.uid)}
                              title="移除此别名"
                            >
                              <Icon name="trash" />
                            </button>
                          )}
                        </div>

                        <div className="fgrid-3">
                          <div className="ffield">
                            <label>
                              模型别名 <span className="r">*</span>
                            </label>
                            <ComboboxInput
                              value={row.alias}
                              options={ALIAS_SUGGESTIONS}
                              placeholder="如 planner / worker"
                              mono
                              onChange={(v) => updateAlias(row.uid, { alias: v })}
                            />
                          </div>

                          <div className="ffield" style={{ gridColumn: 'span 2' }}>
                            <div className="flabel-row">
                              <label>
                                模型 (Model ID) <span className="r">*</span>
                              </label>
                              <span className="d mono" style={{ fontSize: 11 }}>
                                {fetchedModels.length > 0 ? '已加载上游下拉候选' : '可下拉选择或直接输入'}
                              </span>
                            </div>
                            <ComboboxInput
                              value={row.model}
                              options={modelSelectOptions}
                              placeholder="点击下拉搜索模型，或手动输入模型 ID"
                              mono
                              onChange={(v) => updateAlias(row.uid, { model: v })}
                              onSelectOption={(opt) => {
                                const meta = opt.meta;
                                if (!meta) return;
                                const patch: Partial<AliasDraft> = {};
                                if (meta.contextWindowTokens && !row.contextWindowTokens) {
                                  patch.contextWindowTokens = String(meta.contextWindowTokens);
                                }
                                if (meta.maxTokens && !row.maxTokens) {
                                  patch.maxTokens = String(meta.maxTokens);
                                }
                                if (Object.keys(patch).length > 0) updateAlias(row.uid, patch);
                              }}
                            />
                          </div>
                        </div>

                        <div className="fgrid-3">
                          <div className="ffield">
                            <label>思考等级</label>
                            <DropdownSelect
                              value={row.thinkingLevel}
                              options={THINKING_OPTIONS}
                              onChange={(v) => updateAlias(row.uid, { thinkingLevel: v })}
                            />
                          </div>

                          <div className="ffield">
                            <label>上下文窗口</label>
                            <ComboboxInput
                              value={row.contextWindowTokens}
                              options={CONTEXT_PRESETS}
                              placeholder="如 128000 / 200000"
                              mono
                              onChange={(v) => updateAlias(row.uid, { contextWindowTokens: v })}
                            />
                          </div>

                          <div className="ffield">
                            <label>最大输出</label>
                            <ComboboxInput
                              value={row.maxTokens}
                              options={MAX_TOKENS_PRESETS}
                              placeholder="如 8192 / 16384"
                              mono
                              onChange={(v) => updateAlias(row.uid, { maxTokens: v })}
                            />
                          </div>
                        </div>

                        <div className="ffield">
                          <label>描述（供模型路由与展示参考）</label>
                          <input
                            className="finput"
                            value={row.description}
                            onChange={(e) => updateAlias(row.uid, { description: e.target.value })}
                            placeholder="例如：用于架构规划与复杂调试 / 快速执行与代码修改"
                          />
                        </div>

                        {/* Collapsible Per-Alias Advanced Overrides */}
                        {row.showAdvanced && (
                          <div className="adv-box">
                            <div className="d mono" style={{ fontSize: 11.5 }}>
                              独立覆盖项（留空即继承顶部全局设置，可用于同配置混搭多厂商模型）
                            </div>
                            <div className="fgrid-2">
                              <div className="ffield">
                                <label>覆盖接口格式</label>
                                <DropdownSelect
                                  value={row.protocol}
                                  options={PROTOCOL_OVERRIDE_OPTIONS}
                                  onChange={(v) => updateAlias(row.uid, { protocol: v })}
                                />
                              </div>
                              <div className="ffield">
                                <label>覆盖接口地址 (Base URL)</label>
                                <input
                                  className="finput mono"
                                  value={row.baseUrl}
                                  onChange={(e) => updateAlias(row.uid, { baseUrl: e.target.value })}
                                  placeholder="留空继承全局"
                                />
                              </div>
                            </div>

                            <div className="fgrid-2">
                              <div className="ffield">
                                <label>覆盖凭证方式</label>
                                <DropdownSelect
                                  value={row.keyMode}
                                  options={[
                                    { value: 'inherit', label: '继承全局凭证' },
                                    { value: 'key', label: '单独填写 API Key' },
                                    { value: 'env', label: '单独指定环境变量' },
                                  ]}
                                  onChange={(v) => updateAlias(row.uid, { keyMode: v as AliasDraft['keyMode'] })}
                                />
                              </div>
                              {row.keyMode !== 'inherit' && (
                                <div className="ffield">
                                  <label>{row.keyMode === 'key' ? '独立 API Key' : '独立环境变量名'}</label>
                                  <input
                                    className="finput mono"
                                    type={row.keyMode === 'key' ? 'password' : 'text'}
                                    value={row.keyMode === 'key' ? row.apiKey : row.apiKeyEnv}
                                    onChange={(e) =>
                                      updateAlias(
                                        row.uid,
                                        row.keyMode === 'key'
                                          ? { apiKey: e.target.value }
                                          : { apiKeyEnv: e.target.value },
                                      )
                                    }
                                    placeholder={row.keyMode === 'key' ? 'sk-...' : 'ANTHROPIC_API_KEY'}
                                  />
                                </div>
                              )}
                            </div>

                            <div className="fgrid-2">
                              <div className="ffield">
                                <label>思考字段名 (thinkingField)</label>
                                <input
                                  className="finput mono"
                                  value={row.thinkingField}
                                  onChange={(e) => updateAlias(row.uid, { thinkingField: e.target.value })}
                                  placeholder="留空按协议默认"
                                />
                              </div>
                              <div className="ffield">
                                <label>流式输出 (stream)</label>
                                <DropdownSelect
                                  value={row.stream}
                                  options={[
                                    { value: '', label: '继承全局 / 默认开启' },
                                    { value: 'true', label: '开启 SSE 流式' },
                                    { value: 'false', label: '关闭流式' },
                                  ]}
                                  onChange={(v) => updateAlias(row.uid, { stream: v as AliasDraft['stream'] })}
                                />
                              </div>
                            </div>

                            <div className="fgrid-4">
                              <div className="ffield">
                                <label>输入价 ($/1M)</label>
                                <input
                                  className="finput mono"
                                  value={row.inputCost}
                                  onChange={(e) => updateAlias(row.uid, { inputCost: e.target.value })}
                                  placeholder="可选"
                                />
                              </div>
                              <div className="ffield">
                                <label>缓存读 ($/1M)</label>
                                <input
                                  className="finput mono"
                                  value={row.cachedCost}
                                  onChange={(e) => updateAlias(row.uid, { cachedCost: e.target.value })}
                                  placeholder="可选"
                                />
                              </div>
                              <div className="ffield">
                                <label>缓存写 ($/1M)</label>
                                <input
                                  className="finput mono"
                                  value={row.cacheWriteCost}
                                  onChange={(e) => updateAlias(row.uid, { cacheWriteCost: e.target.value })}
                                  placeholder="可选"
                                />
                              </div>
                              <div className="ffield">
                                <label>输出价 ($/1M)</label>
                                <input
                                  className="finput mono"
                                  value={row.outputCost}
                                  onChange={(e) => updateAlias(row.uid, { outputCost: e.target.value })}
                                  placeholder="可选"
                                />
                              </div>
                            </div>

                            <div className="fgrid-2">
                              <div className="ffield">
                                <label>自定义 Headers (JSON)</label>
                                <textarea
                                  className="ftextarea mono"
                                  rows={2}
                                  value={row.headersJson}
                                  onChange={(e) => updateAlias(row.uid, { headersJson: e.target.value })}
                                  placeholder='{"X-Custom": "value"}'
                                />
                              </div>
                              <div className="ffield">
                                <label>透传请求参数 (requestOptions JSON)</label>
                                <textarea
                                  className="ftextarea mono"
                                  rows={2}
                                  value={row.requestOptionsJson}
                                  onChange={(e) => updateAlias(row.uid, { requestOptionsJson: e.target.value })}
                                  placeholder='{"temperature": 0.2}'
                                />
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Section 3: Collapsible Global Advanced Options */}
              <div className="fsec">
                <button
                  type="button"
                  className="adv-toggle"
                  onClick={() => setDraft((p) => ({ ...p, showAdvanced: !p.showAdvanced }))}
                >
                  <Icon name={draft.showAdvanced ? 'up' : 'down'} />
                  <span>高级选项</span>
                  <span className="d mono" style={{ fontSize: 11.5 }}>
                    配置简介 · 流式 · 计价默认 · 全局 Headers / requestOptions
                  </span>
                </button>

                {draft.showAdvanced && (
                  <div className="adv-box" style={{ marginTop: 8 }}>
                    <div className="ffield">
                      <label>配置简介 (description)</label>
                      <input
                        className="finput"
                        value={draft.description}
                        onChange={(e) => setDraft((p) => ({ ...p, description: e.target.value }))}
                        placeholder="补充说明该配置适用场景（可选）"
                      />
                    </div>

                    <div className="fgrid-2">
                      <div className="ffield">
                        <label>全局流式开关 (stream)</label>
                        <DropdownSelect
                          value={draft.stream}
                          options={[
                            { value: '', label: '默认开启 SSE 流式' },
                            { value: 'true', label: '显式开启' },
                            { value: 'false', label: '关闭流式' },
                          ]}
                          onChange={(v) => setDraft((p) => ({ ...p, stream: v as ProfileFormDraft['stream'] }))}
                        />
                      </div>
                      <div className="ffield">
                        <label>全局思考字段名 (thinkingField)</label>
                        <input
                          className="finput mono"
                          value={draft.thinkingField}
                          onChange={(e) => setDraft((p) => ({ ...p, thinkingField: e.target.value }))}
                          placeholder="如 reasoning_effort（留空按协议默认）"
                        />
                      </div>
                    </div>

                    <div className="fgrid-4">
                      <div className="ffield">
                        <label>默认输入价 ($/1M)</label>
                        <input
                          className="finput mono"
                          value={draft.inputCost}
                          onChange={(e) => setDraft((p) => ({ ...p, inputCost: e.target.value }))}
                          placeholder="可选"
                        />
                      </div>
                      <div className="ffield">
                        <label>默认缓存读 ($/1M)</label>
                        <input
                          className="finput mono"
                          value={draft.cachedCost}
                          onChange={(e) => setDraft((p) => ({ ...p, cachedCost: e.target.value }))}
                          placeholder="可选"
                        />
                      </div>
                      <div className="ffield">
                        <label>默认缓存写 ($/1M)</label>
                        <input
                          className="finput mono"
                          value={draft.cacheWriteCost}
                          onChange={(e) => setDraft((p) => ({ ...p, cacheWriteCost: e.target.value }))}
                          placeholder="可选"
                        />
                      </div>
                      <div className="ffield">
                        <label>默认输出价 ($/1M)</label>
                        <input
                          className="finput mono"
                          value={draft.outputCost}
                          onChange={(e) => setDraft((p) => ({ ...p, outputCost: e.target.value }))}
                          placeholder="可选"
                        />
                      </div>
                    </div>

                    <div className="fgrid-2">
                      <div className="ffield">
                        <label>全局 Headers (JSON)</label>
                        <textarea
                          className="ftextarea mono"
                          rows={2}
                          value={draft.headersJson}
                          onChange={(e) => setDraft((p) => ({ ...p, headersJson: e.target.value }))}
                          placeholder='{"X-Title": "ClawMinions"}'
                        />
                      </div>
                      <div className="ffield">
                        <label>全局透传参数 (requestOptions JSON)</label>
                        <textarea
                          className="ftextarea mono"
                          rows={2}
                          value={draft.requestOptionsJson}
                          onChange={(e) => setDraft((p) => ({ ...p, requestOptionsJson: e.target.value }))}
                          placeholder='{"temperature": 0.2}'
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>

            <div className="model-form-foot">
              <span className="d mono" style={{ fontSize: 11.5 }}>
                将写入 {draft.scope === 'global' ? '~/.clawminions/models/' : '.clawminions/models/'}
                {draft.id.trim() || slugifyId(draft.name) || '<id>'}.json
              </span>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="play-btn"
                  disabled={busy}
                  onClick={() => void handleSaveForm(false)}
                >
                  仅保存
                </button>
                <button
                  type="button"
                  className="send-pill"
                  disabled={busy}
                  onClick={() => void handleSaveForm(true)}
                >
                  {busy ? '保存中…' : '保存并启用'}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      <FetchedModelPickerDialog
        open={pickerOpen}
        models={fetchedModels}
        endpointUsed={fetchedEndpoint}
        existingModelIds={draft.aliases.map((a) => a.model)}
        fetching={fetchingModels}
        onRefresh={() => void handleFetchModels(false)}
        onApply={handleApplyPickedModels}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}
