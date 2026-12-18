import type { Dispatch, SetStateAction } from 'react';
import type { FetchedRemoteModel, ModelProtocol } from '../../types/lan';
import { Icon } from '../Icons';
import {
  defaultBaseUrl,
  nextAliasUid,
  PROTOCOL_OPTIONS,
  type MobileProfileForm,
} from './modelDraft';

export interface ModelsProfileFormProps {
  connected: boolean;
  form: MobileProfileForm;
  showKey: boolean;
  saving: boolean;
  fetching: boolean;
  fetchedModels: FetchedRemoteModel[];
  fetchResult: string;
  onChangeForm: Dispatch<SetStateAction<MobileProfileForm>>;
  onToggleShowKey: () => void;
  onFetchRemote: () => void;
  onApplyRemoteModel: (remote: FetchedRemoteModel) => void;
  onSave: (activate: boolean) => void;
}

export function ModelsProfileForm({
  connected,
  form,
  showKey,
  saving,
  fetching,
  fetchedModels,
  fetchResult,
  onChangeForm,
  onToggleShowKey,
  onFetchRemote,
  onApplyRemoteModel,
  onSave,
}: ModelsProfileFormProps) {
  return (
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
                onClick={() => onChangeForm(prev => ({ ...prev, scope }))}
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
            onChange={e => onChangeForm(prev => ({ ...prev, name: e.target.value }))}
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
              onChangeForm(prev => {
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
            onChange={e => onChangeForm(prev => ({ ...prev, baseUrl: e.target.value }))}
          />
        </div>

        <div className="settings-divider" />

        <div className="form-field-pad">
          <label className="form-label">认证方式</label>
          <div className="settings-seg is-two">
            <button
              type="button"
              className={`settings-seg-btn ${form.keyMode === 'key' ? 'is-on' : ''}`}
              onClick={() => onChangeForm(prev => ({ ...prev, keyMode: 'key' }))}
            >
              <span>直接填写 API Key</span>
            </button>
            <button
              type="button"
              className={`settings-seg-btn ${form.keyMode === 'env' ? 'is-on' : ''}`}
              onClick={() => onChangeForm(prev => ({ ...prev, keyMode: 'env' }))}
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
                onChange={e => onChangeForm(prev => ({ ...prev, apiKey: e.target.value }))}
              />
              <button
                type="button"
                className="nav-icon-btn"
                onClick={onToggleShowKey}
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
              onChange={e => onChangeForm(prev => ({ ...prev, apiKeyEnv: e.target.value }))}
            />
          )}
        </div>

        <div className="settings-divider" />

        <div className="form-field-pad">
          <button
            type="button"
            className="btn-secondary"
            disabled={!connected || fetching}
            onClick={onFetchRemote}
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
                  onClick={() => onApplyRemoteModel(m)}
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
            onClick={() => onChangeForm(prev => ({
              ...prev,
              aliases: [...prev.aliases, { uid: nextAliasUid(), alias: '', model: '', contextWindowTokens: '', maxTokens: '' }],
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
                    onClick={() => onChangeForm(prev => ({ ...prev, defaultModel: row.alias }))}
                  >
                    {form.defaultModel === row.alias ? '★ 默认入口' : '设为默认'}
                  </button>
                  {form.aliases.length > 1 && (
                    <button
                      type="button"
                      className="btn-ghost-sm"
                      onClick={() => onChangeForm(prev => {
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
                        onChangeForm(prev => {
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
                        onChangeForm(prev => ({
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
                        onChangeForm(prev => ({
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
                        onChangeForm(prev => ({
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
          onClick={() => onSave(false)}
        >
          仅保存
        </button>
        <button
          type="button"
          className="btn-primary"
          disabled={!connected || saving}
          onClick={() => onSave(true)}
        >
          {saving ? '保存中…' : '保存并启用'}
        </button>
      </div>
    </div>
  );
}
