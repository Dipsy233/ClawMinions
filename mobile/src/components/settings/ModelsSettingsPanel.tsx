import { useEffect, useState } from 'react';
import type {
  FetchedRemoteModel,
  FetchRemoteModelsResult,
  ModelAliasEntry,
  ModelProfileInfo,
  ModelProtocol,
  RawModelProfileDocument,
  RawModelProfilePayload,
} from '../../types/lan';
import { Icon } from '../Icons';

export interface ModelsSettingsPanelProps {
  connected: boolean;
  profiles: ModelProfileInfo[];
  onRefresh: () => Promise<ModelProfileInfo[]>;
  onGetRaw: (id: string) => Promise<RawModelProfilePayload>;
  onSwitch: (id: string) => Promise<unknown>;
  onSave: (input: {
    id: string;
    scope: 'global' | 'project';
    profile: RawModelProfileDocument;
    activate?: boolean;
    previousId?: string;
    previousScope?: 'global' | 'project';
    keepExistingApiKey?: boolean;
  }) => Promise<unknown>;
  onDelete: (id: string) => Promise<unknown>;
  onFetchRemoteModels: (params: {
    protocol: string;
    baseUrl: string;
    apiKey?: string;
    apiKeyEnv?: string;
    profileId?: string;
  }) => Promise<FetchRemoteModelsResult>;
  onBack: () => void;
}

const PROTOCOL_OPTIONS: ReadonlyArray<{ value: ModelProtocol; label: string; hint: string }> = [
  { value: 'openai-chat', label: 'OpenAI 兼容 (Chat)', hint: '/v1/chat/completions' },
  { value: 'openai-responses', label: 'OpenAI Responses', hint: '/v1/responses' },
  { value: 'anthropic-messages', label: 'Anthropic Claude', hint: '/v1/messages' },
  { value: 'google-gemini', label: 'Google Gemini', hint: '/v1beta/models' },
];

function defaultBaseUrl(protocol: ModelProtocol): string {
  if (protocol === 'anthropic-messages') return 'https://api.anthropic.com/v1';
  if (protocol === 'google-gemini') return 'https://generativelanguage.googleapis.com/v1beta';
  return 'https://api.openai.com/v1';
}

function slugifyId(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

interface AliasRow {
  uid: string;
  alias: string;
  model: string;
  contextWindowTokens: string;
  maxTokens: string;
}

interface MobileProfileForm {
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
}

let uidSeq = 1;
const nextUid = () => `a-${uidSeq++}`;

function makeBlankForm(): MobileProfileForm {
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
    aliases: [{ uid: nextUid(), alias: 'default', model: '', contextWindowTokens: '', maxTokens: '' }],
  };
}

function rawToForm(payload: RawModelProfilePayload): MobileProfileForm {
  const raw = payload.raw ?? { defaultModel: 'default', models: {} };
  const rawModels = raw.models && typeof raw.models === 'object' ? raw.models : {};
  const entries = Object.entries(rawModels);
  const firstEntry = entries[0]?.[1];
  const rawProto = String(raw.protocol ?? firstEntry?.protocol ?? 'openai-chat') as ModelProtocol;
  const protocol: ModelProtocol = PROTOCOL_OPTIONS.some(p => p.value === rawProto) ? rawProto : 'openai-chat';
  const baseUrl = String(raw.baseUrl ?? firstEntry?.baseUrl ?? defaultBaseUrl(protocol));
  const hasEnv = Boolean(raw.apiKeyEnv || firstEntry?.apiKeyEnv);
  const hasKey = Boolean(payload.hasApiKey || raw.hasApiKey || raw.apiKey || firstEntry?.apiKey);
  const aliases: AliasRow[] = entries.length > 0
    ? entries.map(([alias, entry]) => ({
        uid: nextUid(),
        alias,
        model: String(entry?.model ?? ''),
        contextWindowTokens: entry?.contextWindowTokens ? String(entry.contextWindowTokens) : '',
        maxTokens: entry?.maxTokens ? String(entry.maxTokens) : '',
      }))
    : [{ uid: nextUid(), alias: raw.defaultModel || 'default', model: '', contextWindowTokens: '', maxTokens: '' }];

  return {
    editingId: payload.id,
    previousScope: payload.source === 'project' ? 'project' : 'global',
    hasExistingKey: hasKey,
    id: payload.id,
    name: String(raw.name || payload.id),
    scope: payload.source === 'project' ? 'project' : 'global',
    protocol,
    baseUrl,
    keyMode: hasEnv && !hasKey ? 'env' : 'key',
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    apiKeyEnv: String(raw.apiKeyEnv ?? firstEntry?.apiKeyEnv ?? ''),
    defaultModel: raw.defaultModel || aliases[0]!.alias,
    aliases,
  };
}

function sourceLabel(source: ModelProfileInfo['source']): string {
  if (source === 'project') return '当前项目';
  if (source === 'config') return '启动参数';
  return '全局';
}

export function ModelsSettingsPanel({
  connected,
  profiles,
  onRefresh,
  onGetRaw,
  onSwitch,
  onSave,
  onDelete,
  onFetchRemoteModels,
  onBack,
}: ModelsSettingsPanelProps) {
  const [subView, setSubView] = useState<'list' | 'form'>('list');
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const [form, setForm] = useState<MobileProfileForm>(makeBlankForm);
  const [showKey, setShowKey] = useState(false);
  const [saving, setSaving] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchedModels, setFetchedModels] = useState<FetchedRemoteModel[]>([]);
  const [fetchResult, setFetchResult] = useState('');

  useEffect(() => {
    if (!connected) return;
    let alive = true;
    setLoading(true);
    void onRefresh()
      .catch(err => {
        if (alive) setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => { alive = false; };
  }, [connected, onRefresh]);

  // Intercept Android back when inside create/edit form so user returns to profile list
  useEffect(() => {
    if (subView !== 'form') return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setSubView('list');
      setError('');
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [subView]);

  async function handleSwitch(id: string) {
    if (!connected || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await onSwitch(id);
      setNotice('已切换当前生效模型配置');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(id: string) {
    if (!connected || busyId) return;
    setBusyId(id);
    setError('');
    setNotice('');
    try {
      await onDelete(id);
      setConfirmDeleteId(null);
      setNotice(`已删除模型配置 ${id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  function openCreate() {
    setForm(makeBlankForm());
    setFetchedModels([]);
    setFetchResult('');
    setShowKey(false);
    setError('');
    setNotice('');
    setSubView('form');
  }

  async function openEdit(profile: ModelProfileInfo) {
    if (!connected || busyId) return;
    setBusyId(profile.id);
    setError('');
    setNotice('');
    try {
      const payload = await onGetRaw(profile.id);
      setForm(rawToForm(payload));
      setFetchedModels([]);
      setFetchResult('');
      setShowKey(false);
      setSubView('form');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleFetchRemote() {
    if (!connected || fetching) return;
    if (!form.baseUrl.trim()) {
      setError('请先填写 Base URL 再测试连接');
      return;
    }
    setFetching(true);
    setError('');
    setFetchResult('');
    try {
      const res = await onFetchRemoteModels({
        protocol: form.protocol,
        baseUrl: form.baseUrl.trim(),
        ...(form.keyMode === 'key' && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        ...(form.keyMode === 'env' && form.apiKeyEnv.trim() ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
        ...(form.editingId && !form.apiKey.trim() ? { profileId: form.editingId } : {}),
      });
      const list = Array.isArray(res?.models) ? res.models : [];
      setFetchedModels(list);
      setFetchResult(`连接成功 · 拉取到 ${list.length} 个远端模型（点下方模型名可直接填入）`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setFetching(false);
    }
  }

  function applyRemoteModel(remote: FetchedRemoteModel) {
    setForm(prev => {
      const next = [...prev.aliases];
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
          uid: nextUid(),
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
    });
  }

  async function handleSave(activate: boolean) {
    if (!connected || saving) return;
    setError('');
    const id = (form.id.trim() || slugifyId(form.name)).trim();
    if (!id) {
      setError('请填写配置名称或配置 ID');
      return;
    }
    if (!form.baseUrl.trim()) {
      setError('请填写 Base URL');
      return;
    }
    try {
      const url = new URL(form.baseUrl.trim());
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol');
    } catch {
      setError('Base URL 必须是合法的 http:// 或 https:// 地址');
      return;
    }

    const models: Record<string, ModelAliasEntry> = {};
    for (const row of form.aliases) {
      const alias = row.alias.trim();
      const modelId = row.model.trim();
      if (!alias) {
        setError('存在空的模型别名，请填写或删除');
        return;
      }
      if (!modelId) {
        setError(`别名 "${alias}" 尚未填写模型名称`);
        return;
      }
      if (models[alias]) {
        setError(`模型别名 "${alias}" 重复`);
        return;
      }
      const entry: ModelAliasEntry = { model: modelId };
      if (row.contextWindowTokens.trim()) {
        const n = Number(row.contextWindowTokens.trim());
        if (!Number.isSafeInteger(n) || n < 1) {
          setError(`别名 "${alias}" 的上下文窗口必须为正整数`);
          return;
        }
        entry.contextWindowTokens = n;
      }
      if (row.maxTokens.trim()) {
        const n = Number(row.maxTokens.trim());
        if (!Number.isSafeInteger(n) || n < 1) {
          setError(`别名 "${alias}" 的最大输出必须为正整数`);
          return;
        }
        entry.maxTokens = n;
      }
      models[alias] = entry;
    }

    const aliasKeys = Object.keys(models);
    if (aliasKeys.length === 0) {
      setError('请至少添加一个模型别名');
      return;
    }
    const defaultModel = aliasKeys.includes(form.defaultModel) ? form.defaultModel : aliasKeys[0]!;
    const keepExistingApiKey = Boolean(form.editingId && form.keyMode === 'key' && !form.apiKey.trim() && form.hasExistingKey);

    const payload: RawModelProfileDocument = {
      name: form.name.trim() || id,
      protocol: form.protocol,
      baseUrl: form.baseUrl.trim(),
      ...(form.keyMode === 'key' && form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      ...(form.keyMode === 'env' && form.apiKeyEnv.trim() ? { apiKeyEnv: form.apiKeyEnv.trim() } : {}),
      defaultModel,
      models,
    };

    setSaving(true);
    try {
      await onSave({
        id,
        scope: form.scope,
        profile: payload,
        activate,
        previousId: form.editingId,
        previousScope: form.previousScope,
        keepExistingApiKey,
      });
      setNotice(activate ? `已保存并启用「${payload.name}」` : `已保存配置「${payload.name}」`);
      setSubView('list');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button
          type="button"
          className="nav-icon-btn"
          onClick={() => {
            if (subView === 'form') {
              setSubView('list');
              setError('');
            } else {
              onBack();
            }
          }}
          aria-label="返回"
        >
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>{subView === 'form' ? (form.editingId ? '编辑模型配置' : '新建模型配置') : '模型配置管理'}</strong>
          <small>
            {subView === 'form'
              ? '保存后实时同步到电脑端工作台'
              : `共 ${profiles.length} 个配置 · 点击切换或编辑`}
          </small>
        </div>
        {subView === 'list' && (
          <div className="nav-actions">
            <button
              type="button"
              className="nav-icon-btn"
              disabled={!connected || loading}
              onClick={() => {
                setLoading(true);
                setError('');
                void onRefresh()
                  .catch(err => setError(err instanceof Error ? err.message : String(err)))
                  .finally(() => setLoading(false));
              }}
              aria-label="刷新模型配置"
            >
              <Icon name="refresh" className={`ico ${loading ? 'is-spin' : ''}`} />
            </button>
            <button
              type="button"
              className="nav-icon-btn is-on"
              disabled={!connected}
              onClick={openCreate}
              aria-label="新建模型配置"
            >
              <Icon name="plus" />
            </button>
          </div>
        )}
      </header>

      <div className="page-scroll settings-body">
        {!connected && (
          <p className="alert-banner" role="alert">
            请先连接电脑工作台后再管理模型配置。
          </p>
        )}
        {error && <p className="alert-banner" role="alert">{error}</p>}
        {notice && <p className="success-banner" role="status">{notice}</p>}

        {subView === 'list' ? (
          <>
            <button
              type="button"
              className="btn-primary new-session-btn"
              disabled={!connected}
              onClick={openCreate}
            >
              <Icon name="plus" className="ico" />
              <span>新建模型配置</span>
            </button>

            {loading && profiles.length === 0 ? (
              <div className="empty-card"><p>正在读取电脑端模型配置…</p></div>
            ) : profiles.length === 0 ? (
              <div className="empty-card">
                <Icon name="cpu" className="empty-ico" />
                <strong>尚无可用模型配置</strong>
                <p>点击上方按钮添加一个 API 配置，立即同步到电脑端。</p>
              </div>
            ) : (
              <div className="list-group">
                {profiles.map(profile => {
                  const isBusy = busyId === profile.id;
                  const isConfirmDel = confirmDeleteId === profile.id;
                  return (
                    <div key={profile.id} className={`remote-card ${profile.active ? 'is-active' : ''}`}>
                      <div className="remote-card-head">
                        <div className="remote-card-copy">
                          <div className="remote-card-title-row">
                            <strong>{profile.name || profile.id}</strong>
                            {profile.active && <span className="pill-tag is-accent">当前生效</span>}
                            <span className="pill-tag">{sourceLabel(profile.source)}</span>
                          </div>
                          <small className="mono">
                            默认模型：{profile.defaultModel} · {profile.aliases.length} 个别名
                          </small>
                          <small className={profile.ready ? 'text-ok' : 'text-warn'}>
                            {profile.ready
                              ? '状态：已就绪'
                              : `缺少密钥环境变量：${profile.missingEnv.join(', ') || '未配置 API Key'}`}
                          </small>
                        </div>
                      </div>
                      <div className="remote-card-actions">
                        {!profile.active && (
                          <button
                            type="button"
                            className="btn-primary btn-sm"
                            disabled={!connected || isBusy}
                            onClick={() => void handleSwitch(profile.id)}
                          >
                            {isBusy ? '切换中…' : '设为当前'}
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn-secondary btn-sm"
                          disabled={!connected || isBusy}
                          onClick={() => void openEdit(profile)}
                        >
                          <Icon name="edit" className="ico-xs" />
                          <span>编辑</span>
                        </button>
                        {profile.source !== 'config' && (
                          isConfirmDel ? (
                            <>
                              <button
                                type="button"
                                className="btn-danger-sm"
                                disabled={!connected || isBusy}
                                onClick={() => void handleDelete(profile.id)}
                              >
                                {isBusy ? '删除中…' : '确认删除'}
                              </button>
                              <button
                                type="button"
                                className="btn-ghost-sm"
                                onClick={() => setConfirmDeleteId(null)}
                              >
                                取消
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn-ghost-sm"
                              disabled={!connected || isBusy}
                              onClick={() => setConfirmDeleteId(profile.id)}
                              aria-label={`删除 ${profile.name}`}
                            >
                              <Icon name="trash" className="ico-xs" />
                            </button>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="settings-form">
            <div className="settings-card">
              <div className="form-field-pad">
                <label className="form-label">保存位置</label>
                <div className="settings-seg is-two">
                  {(['global', 'project'] as const).map(scope => (
                    <button
                      key={scope}
                      type="button"
                      className={`settings-seg-btn ${form.scope === scope ? 'is-on' : ''}`}
                      onClick={() => setForm(prev => ({ ...prev, scope }))}
                    >
                      <span>{scope === 'global' ? '全局配置' : '当前项目'}</span>
                      <em>{scope === 'global' ? '所有项目共享' : '仅当前工作区'}</em>
                    </button>
                  ))}
                </div>
              </div>

              <div className="settings-divider" />

              <div className="form-field-pad">
                <label className="form-label" htmlFor="m-prof-name">配置名称</label>
                <input
                  id="m-prof-name"
                  className="mobile-input"
                  type="text"
                  placeholder="例如：OpenAI 主力 / DeepSeek"
                  value={form.name}
                  onChange={e => setForm(prev => ({ ...prev, name: e.target.value }))}
                />
              </div>

              <div className="settings-divider" />

              <div className="form-field-pad">
                <label className="form-label" htmlFor="m-prof-proto">协议类型</label>
                <select
                  id="m-prof-proto"
                  className="mobile-select"
                  value={form.protocol}
                  onChange={e => {
                    const nextProto = e.target.value as ModelProtocol;
                    setForm(prev => {
                      const prevDefault = defaultBaseUrl(prev.protocol);
                      const shouldReplace = !prev.baseUrl.trim() || prev.baseUrl.trim() === prevDefault;
                      return {
                        ...prev,
                        protocol: nextProto,
                        baseUrl: shouldReplace ? defaultBaseUrl(nextProto) : prev.baseUrl,
                      };
                    });
                  }}
                >
                  {PROTOCOL_OPTIONS.map(opt => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label} ({opt.hint})
                    </option>
                  ))}
                </select>
              </div>

              <div className="settings-divider" />

              <div className="form-field-pad">
                <label className="form-label" htmlFor="m-prof-url">Base URL</label>
                <input
                  id="m-prof-url"
                  className="mobile-input mono"
                  type="url"
                  placeholder="https://api.openai.com/v1"
                  value={form.baseUrl}
                  onChange={e => setForm(prev => ({ ...prev, baseUrl: e.target.value }))}
                />
              </div>

              <div className="settings-divider" />

              <div className="form-field-pad">
                <label className="form-label">认证方式</label>
                <div className="settings-seg is-two">
                  <button
                    type="button"
                    className={`settings-seg-btn ${form.keyMode === 'key' ? 'is-on' : ''}`}
                    onClick={() => setForm(prev => ({ ...prev, keyMode: 'key' }))}
                  >
                    <span>直接填写 API Key</span>
                  </button>
                  <button
                    type="button"
                    className={`settings-seg-btn ${form.keyMode === 'env' ? 'is-on' : ''}`}
                    onClick={() => setForm(prev => ({ ...prev, keyMode: 'env' }))}
                  >
                    <span>PC 环境变量</span>
                  </button>
                </div>

                {form.keyMode === 'key' ? (
                  <div className="input-with-btn">
                    <input
                      className="mobile-input mono"
                      type={showKey ? 'text' : 'password'}
                      placeholder={
                        form.editingId && form.hasExistingKey
                          ? '留空将保留电脑端已保存的 API Key'
                          : '输入 sk-… 密钥'
                      }
                      value={form.apiKey}
                      onChange={e => setForm(prev => ({ ...prev, apiKey: e.target.value }))}
                    />
                    <button
                      type="button"
                      className="nav-icon-btn"
                      onClick={() => setShowKey(v => !v)}
                      aria-label={showKey ? '隐藏密钥' : '显示密钥'}
                    >
                      <Icon name={showKey ? 'eyeOff' : 'eye'} className="ico-xs" />
                    </button>
                  </div>
                ) : (
                  <input
                    className="mobile-input mono"
                    type="text"
                    placeholder="例如：OPENAI_API_KEY"
                    value={form.apiKeyEnv}
                    onChange={e => setForm(prev => ({ ...prev, apiKeyEnv: e.target.value }))}
                  />
                )}
              </div>

              <div className="settings-divider" />

              <div className="form-field-pad">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={!connected || fetching}
                  onClick={() => void handleFetchRemote()}
                >
                  <Icon name="refresh" className={`ico-xs ${fetching ? 'is-spin' : ''}`} />
                  <span>{fetching ? '正在测试并拉取远端模型…' : '测试连接 / 拉取远端模型'}</span>
                </button>
                {fetchResult && <small className="text-ok">{fetchResult}</small>}
                {fetchedModels.length > 0 && (
                  <div className="remote-model-chips">
                    {fetchedModels.slice(0, 24).map(m => (
                      <button
                        key={m.id}
                        type="button"
                        className="remote-model-chip"
                        onClick={() => applyRemoteModel(m)}
                      >
                        {m.id}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="settings-section">
              <div className="section-label">
                <span>模型别名映射</span>
                <button
                  type="button"
                  className="inline-link-btn"
                  onClick={() => setForm(prev => ({
                    ...prev,
                    aliases: [...prev.aliases, { uid: nextUid(), alias: '', model: '', contextWindowTokens: '', maxTokens: '' }],
                  }))}
                >
                  + 添加别名
                </button>
              </div>
              <div className="list-group">
                {form.aliases.map((row, index) => (
                  <div key={row.uid} className="settings-card">
                    <div className="form-field-pad">
                      <div className="alias-row-head">
                        <button
                          type="button"
                          className={`pill-tag ${form.defaultModel === row.alias ? 'is-accent' : ''}`}
                          onClick={() => setForm(prev => ({ ...prev, defaultModel: row.alias }))}
                        >
                          {form.defaultModel === row.alias ? '★ 默认入口' : '设为默认'}
                        </button>
                        {form.aliases.length > 1 && (
                          <button
                            type="button"
                            className="btn-ghost-sm"
                            onClick={() => setForm(prev => {
                              const next = prev.aliases.filter(a => a.uid !== row.uid);
                              return {
                                ...prev,
                                aliases: next,
                                defaultModel: next.some(a => a.alias === prev.defaultModel) ? prev.defaultModel : next[0]!.alias,
                              };
                            })}
                          >
                            删除
                          </button>
                        )}
                      </div>
                      <div className="form-grid-2">
                        <div>
                          <label className="form-label">别名 #{index + 1}</label>
                          <input
                            className="mobile-input mono"
                            type="text"
                            placeholder="default / planner"
                            value={row.alias}
                            onChange={e => {
                              const val = e.target.value;
                              setForm(prev => {
                                const wasDefault = prev.defaultModel === row.alias;
                                return {
                                  ...prev,
                                  defaultModel: wasDefault ? val : prev.defaultModel,
                                  aliases: prev.aliases.map(a => a.uid === row.uid ? { ...a, alias: val } : a),
                                };
                              });
                            }}
                          />
                        </div>
                        <div>
                          <label className="form-label">远端模型 ID</label>
                          <input
                            className="mobile-input mono"
                            type="text"
                            placeholder="gpt-4.1 / claude-sonnet-4-5"
                            value={row.model}
                            onChange={e => {
                              const val = e.target.value;
                              setForm(prev => ({
                                ...prev,
                                aliases: prev.aliases.map(a => a.uid === row.uid ? { ...a, model: val } : a),
                              }));
                            }}
                          />
                        </div>
                      </div>
                      <div className="form-grid-2">
                        <div>
                          <label className="form-label">上下文窗口 (选填)</label>
                          <input
                            className="mobile-input mono"
                            type="number"
                            inputMode="numeric"
                            placeholder="128000"
                            value={row.contextWindowTokens}
                            onChange={e => {
                              const val = e.target.value;
                              setForm(prev => ({
                                ...prev,
                                aliases: prev.aliases.map(a => a.uid === row.uid ? { ...a, contextWindowTokens: val } : a),
                              }));
                            }}
                          />
                        </div>
                        <div>
                          <label className="form-label">最大输出 (选填)</label>
                          <input
                            className="mobile-input mono"
                            type="number"
                            inputMode="numeric"
                            placeholder="16384"
                            value={row.maxTokens}
                            onChange={e => {
                              const val = e.target.value;
                              setForm(prev => ({
                                ...prev,
                                aliases: prev.aliases.map(a => a.uid === row.uid ? { ...a, maxTokens: val } : a),
                              }));
                            }}
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="form-submit-row">
              <button
                type="button"
                className="btn-secondary"
                disabled={!connected || saving}
                onClick={() => void handleSave(false)}
              >
                仅保存
              </button>
              <button
                type="button"
                className="btn-primary"
                disabled={!connected || saving}
                onClick={() => void handleSave(true)}
              >
                {saving ? '保存中…' : '保存并启用'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
