import React from 'react';
import { Icon } from '../Icons';
import { SettingsScope } from '../SettingsScope';
import { ComboboxInput, DropdownSelect } from '../FormSelects';
import {
  ALIAS_SUGGESTIONS,
  CONTEXT_PRESETS,
  FALLBACK_MODELS_BY_PROTOCOL,
  MAX_TOKENS_PRESETS,
  PROTOCOL_OPTIONS,
  PROTOCOL_OVERRIDE_OPTIONS,
  THINKING_OPTIONS,
  defaultBaseUrl,
  formatCompactK,
  makeEmptyAlias,
  slugifyId,
  type AliasDraft,
  type ProfileFormDraft,
} from './draft';
import type { FetchedRemoteModel } from '../../types/bridge';

/**
 * Add / edit profile form: connection basics, per-alias overrides and global
 * advanced options.
 *
 * Fully controlled — the draft lives in the modal so switching sub-views or
 * reopening the dialog never loses in-progress edits.
 */
export interface ProfileFormViewProps {
  draft: ProfileFormDraft;
  globalModelsDir: string;
  projectModelsDir: string;
  projectOverride: boolean;
  setDraft: React.Dispatch<React.SetStateAction<ProfileFormDraft>>;
  formError: string;
  busy: boolean;
  connectionResult: string;
  fetchError: string;
  onTestConnection: () => void;
  showKey: boolean;
  onToggleKey: () => void;
  fetchedModels: FetchedRemoteModel[];
  fetchingModels: boolean;
  onFetchModels: () => void;
  onOpenPicker: () => void;
  onSave: (activate: boolean) => void;
  onCancel: () => void;
  onUpdateAlias: (uid: string, patch: Partial<AliasDraft>) => void;
  onRemoveAlias: (uid: string) => void;
  onProtocolChange: (next: string) => void;
}

export function ProfileFormView(props: ProfileFormViewProps) {
  const {
    draft, setDraft, formError, busy, showKey, onToggleKey,
    fetchedModels, fetchingModels, onFetchModels, onOpenPicker,
    connectionResult, fetchError, onTestConnection,
    onSave, onCancel, onUpdateAlias, onRemoveAlias, onProtocolChange,
  } = props;

  const modelOptions: ReadonlyArray<import('../FormSelects').SelectOption<FetchedRemoteModel>> =
    fetchedModels.length > 0
      ? fetchedModels.map((m) => {
          const capBits = [
            m.contextWindowTokens ? `ctx ${formatCompactK(m.contextWindowTokens)}` : '',
            m.maxTokens ? `out ${formatCompactK(m.maxTokens)}` : '',
          ].filter(Boolean);
          return {
            value: m.id,
            label: m.id,
            hint: [m.ownedBy, ...capBits].filter(Boolean).join(' · ') || undefined,
            meta: m,
          };
        })
      : (FALLBACK_MODELS_BY_PROTOCOL[draft.protocol] ?? FALLBACK_MODELS_BY_PROTOCOL['openai-chat']!) as ReadonlyArray<
          import('../FormSelects').SelectOption<FetchedRemoteModel>
        >;

  return (
    <>
      <div className="modal-body model-form-body" aria-busy={busy}>
        <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
        {formError && <div className="form-err" role="alert">{formError}</div>}
        {fetchError && <div className="form-err" role="alert">{fetchError}</div>}
        {connectionResult && <div className="compact-note" role="status">{connectionResult}</div>}

        <SettingsScope scope={draft.scope} globalFile={props.globalModelsDir} projectFile={props.projectModelsDir}
          busy={busy} onChange={scope => setDraft(prev => ({ ...prev, scope }))} overridden={props.projectOverride}
          detail={`${props.projectOverride ? '当前项目文件优先' : '未发现同名项目文件'}。保存并启用时，模型选择也写入此作用域。`} />
        {draft.previousScope && draft.previousScope !== draft.scope && <div className="compact-note">跨作用域将另存新文件，保留原文件及其凭证。</div>}
        {draft.scope === 'project' && <div className="compact-note">项目文件可能随仓库共享，请优先使用环境变量，避免提交密钥。</div>}
        {/* Section 1: Basic Connection */}
        <div className="fsec">
          <div className="fsec-head">
            <strong>基础连接</strong>
            <button type="button" className="fetch-btn" disabled={busy || fetchingModels || !draft.baseUrl.trim()} onClick={onTestConnection} title="测试模型列表接口，不发送推理请求">{fetchingModels ? '测试中…' : '测试连接'}</button>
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
                onChange={onProtocolChange}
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
                      onClick={onToggleKey}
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
                  onClick={() => onFetchModels()}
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
                  onClick={() => onFetchModels()}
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
                onClick={() => onOpenPicker()}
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
                      title="设为此模型组的默认入口；启用模型组后，新任务将使用此别名"
                    >
                      <Icon name="star" />
                      <span>{isDef ? '默认入口' : '设为默认'}</span>
                    </button>
                    <span style={{ flex: 1 }} />
                    <button
                      type="button"
                      className="pill-btn"
                      onClick={() => onUpdateAlias(row.uid, { showAdvanced: !row.showAdvanced })}
                    >
                      <Icon name={row.showAdvanced ? 'up' : 'down'} />
                      <span>高级覆盖</span>
                    </button>
                    {draft.aliases.length > 1 && (
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => onRemoveAlias(row.uid)}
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
                        onChange={(v) => onUpdateAlias(row.uid, { alias: v })}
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
                        options={modelOptions}
                        placeholder="点击下拉搜索模型，或手动输入模型 ID"
                        mono
                        onChange={(v) => onUpdateAlias(row.uid, { model: v })}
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
                          if (Object.keys(patch).length > 0) onUpdateAlias(row.uid, patch);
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
                        onChange={(v) => onUpdateAlias(row.uid, { thinkingLevel: v })}
                      />
                    </div>

                    <div className="ffield">
                      <label>上下文窗口</label>
                      <ComboboxInput
                        value={row.contextWindowTokens}
                        options={CONTEXT_PRESETS}
                        placeholder="如 262144 / 200000"
                        mono
                        onChange={(v) => onUpdateAlias(row.uid, { contextWindowTokens: v })}
                      />
                    </div>

                    <div className="ffield">
                      <label>最大输出</label>
                      <ComboboxInput
                        value={row.maxTokens}
                        options={MAX_TOKENS_PRESETS}
                        placeholder="如 128000 / 16384"
                        mono
                        onChange={(v) => onUpdateAlias(row.uid, { maxTokens: v })}
                      />
                    </div>
                  </div>

                  <div className="ffield">
                    <label>描述（供模型路由与展示参考）</label>
                    <input
                      className="finput"
                      value={row.description}
                      onChange={(e) => onUpdateAlias(row.uid, { description: e.target.value })}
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
                            onChange={(v) => onUpdateAlias(row.uid, { protocol: v })}
                          />
                        </div>
                        <div className="ffield">
                          <label>覆盖接口地址 (Base URL)</label>
                          <input
                            className="finput mono"
                            value={row.baseUrl}
                            onChange={(e) => onUpdateAlias(row.uid, { baseUrl: e.target.value })}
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
                            onChange={(v) => onUpdateAlias(row.uid, { keyMode: v as AliasDraft['keyMode'] })}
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
                                onUpdateAlias(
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
                            onChange={(e) => onUpdateAlias(row.uid, { thinkingField: e.target.value })}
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
                            onChange={(v) => onUpdateAlias(row.uid, { stream: v as AliasDraft['stream'] })}
                          />
                        </div>
                      </div>

                      <div className="fgrid-4">
                        <div className="ffield">
                          <label>输入价 ($/1M)</label>
                          <input
                            className="finput mono"
                            value={row.inputCost}
                            onChange={(e) => onUpdateAlias(row.uid, { inputCost: e.target.value })}
                            placeholder="可选"
                          />
                        </div>
                        <div className="ffield">
                          <label>缓存读 ($/1M)</label>
                          <input
                            className="finput mono"
                            value={row.cachedCost}
                            onChange={(e) => onUpdateAlias(row.uid, { cachedCost: e.target.value })}
                            placeholder="可选"
                          />
                        </div>
                        <div className="ffield">
                          <label>缓存写 ($/1M)</label>
                          <input
                            className="finput mono"
                            value={row.cacheWriteCost}
                            onChange={(e) => onUpdateAlias(row.uid, { cacheWriteCost: e.target.value })}
                            placeholder="可选"
                          />
                        </div>
                        <div className="ffield">
                          <label>输出价 ($/1M)</label>
                          <input
                            className="finput mono"
                            value={row.outputCost}
                            onChange={(e) => onUpdateAlias(row.uid, { outputCost: e.target.value })}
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
                            onChange={(e) => onUpdateAlias(row.uid, { headersJson: e.target.value })}
                            placeholder='{"X-Custom": "value"}'
                          />
                        </div>
                        <div className="ffield">
                          <label>透传请求参数 (requestOptions JSON)</label>
                          <textarea
                            className="ftextarea mono"
                            rows={2}
                            value={row.requestOptionsJson}
                            onChange={(e) => onUpdateAlias(row.uid, { requestOptionsJson: e.target.value })}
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
        </fieldset>
      </div>

      <div className="model-form-foot">
        <span className="d mono" style={{ fontSize: 11.5 }}>
          将写入{draft.scope === 'global' ? '全局' : '项目'}模型目录 /
          {draft.id.trim() || slugifyId(draft.name) || '<id>'}.json
        </span>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="play-btn"
            disabled={busy}
            onClick={() => onSave(false)}
          >
            {busy ? '处理中…' : '仅保存'}
          </button>
          <button
            type="button"
            className="send-pill"
            disabled={busy}
            onClick={() => onSave(true)}
          >
            {busy ? '保存中…' : '保存并启用'}
          </button>
        </div>
      </div>
    </>
  );
}
