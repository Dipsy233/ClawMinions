import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../Icons';
import { Dialog } from '../Dialog';
import { DEFAULT_SETTINGS_SCOPE, SettingsScope } from '../SettingsScope';
import {
  buildScopeDraft,
  formatJsonDraftValue,
  groupSchemaFields,
  validateAndSerializeDraft,
  type PluginConfigScope,
} from './configDraft';
import type { PluginConfigField, PluginConfigPayload } from '../../types/bridge';

// Persist a sparse layer, never the displayed fallback values (which may include global secrets).
function layerDraft(config: PluginConfigPayload, scope: PluginConfigScope) {
  const values = buildScopeDraft(config, scope);
  return Object.fromEntries(Object.entries(values).filter(([key]) => Object.hasOwn(config[scope], key)));
}

export interface PluginConfigFormProps {
  pluginId: string;
  config: PluginConfigPayload | null;
  loading: boolean;
  loadError: string;
  busy: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  onReloadConfig: () => Promise<void>;
  onSaveConfig: (
    pluginId: string,
    scope: PluginConfigScope,
    values: Record<string, unknown>,
    options?: { reset?: boolean },
  ) => Promise<void>;
}

/**
 * Dynamic schema-driven personalization form for plugin settings.
 * Supports global / project scope switching, grouped fields, secret masking, validation and reset.
 */
export function PluginConfigForm({
  pluginId,
  config,
  loading,
  loadError,
  busy,
  onDirtyChange,
  onReloadConfig,
  onSaveConfig,
}: PluginConfigFormProps) {
  const [scope, setScope] = useState<PluginConfigScope>(DEFAULT_SETTINGS_SCOPE);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [baseline, setBaseline] = useState<string>('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState('');
  const [revealedSecrets, setRevealedSecrets] = useState<Record<string, boolean>>({});
  const [pendingScope, setPendingScope] = useState<PluginConfigScope | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const lastPluginIdRef = useRef<string | null>(null);
  const lastConfigContextRef = useRef<string | null>(null);

  const sameConfigFile = !config?.projectFile || config.globalFile === config.projectFile;
  const inherited = useMemo(() => config ? buildScopeDraft({ ...config, [scope]: {} }, scope) : {}, [config, scope]);

  useEffect(() => {
    if (!config || config.pluginId !== pluginId) return;
    const contextKey = `${pluginId}\n${config.projectFile ?? ''}`;
    const isNewContext = lastConfigContextRef.current !== contextKey;
    const isNewPlugin = lastPluginIdRef.current !== pluginId;
    lastPluginIdRef.current = pluginId;
    if (isNewContext) lastConfigContextRef.current = contextKey;
    const nextScope: PluginConfigScope = isNewContext
      ? sameConfigFile || Object.keys(config.project).length === 0 ? DEFAULT_SETTINGS_SCOPE : 'project'
      : scope;
    const nextDraft = layerDraft(config, nextScope);
    setScope(nextScope);
    if (isNewContext) {
      setDraft(nextDraft);
      setBaseline(JSON.stringify(nextDraft));
    }
    setFieldErrors({});
    setSubmitError('');
    if (isNewPlugin) setRevealedSecrets({});
    setConfirmReset(false);
  }, [config, pluginId, sameConfigFile]);

  const dirty = Boolean(config) && JSON.stringify(draft) !== baseline;

  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);

  const groups = useMemo(() => groupSchemaFields(config?.schema), [config?.schema]);

  const applyScopeSwitch = (nextScope: PluginConfigScope) => {
    if (!config) return;
    const nextDraft = layerDraft(config, nextScope);
    setScope(nextScope);
    setDraft(nextDraft);
    setBaseline(JSON.stringify(nextDraft));
    setFieldErrors({});
    setSubmitError('');
    setRevealedSecrets({});
    setPendingScope(null);
  };

  const requestScopeSwitch = (nextScope: PluginConfigScope) => {
    if (nextScope === scope || busy) return;
    if (dirty) setPendingScope(nextScope);
    else applyScopeSwitch(nextScope);
  };

  const updateField = (key: string, value: unknown) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const copy = { ...prev };
      delete copy[key];
      return copy;
    });
    setSubmitError('');
  };

  const handleSave = async () => {
    if (!config || busy) return;
    const schema = config.schema;
    const validated = validateAndSerializeDraft(schema && {
      ...schema, fields: schema.fields.filter(field => Object.hasOwn(draft, field.key)),
    }, draft);
    if (!validated.ok) {
      const nextErrs: Record<string, string> = {};
      for (const e of validated.errors) nextErrs[e.key] = e.message;
      setFieldErrors(nextErrs);
      setSubmitError('请先修正表单中的校验错误');
      return;
    }
    setFieldErrors({});
    setSubmitError('');
    try {
      await onSaveConfig(pluginId, scope, validated.values);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleResetScope = async () => {
    if (!config || busy) return;
    setConfirmReset(false);
    setSubmitError('');
    try {
      await onSaveConfig(pluginId, scope, {}, { reset: true });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  };

  const renderFieldInput = (field: PluginConfigField) => {
    const val = Object.hasOwn(draft, field.key) ? draft[field.key] : inherited[field.key];
    const inputId = `plugin-cfg-${pluginId}-${field.key}`;

    switch (field.type) {
      case 'boolean':
        return (
          <label className="ext-switch-row" htmlFor={inputId}>
            <span className="ext-switch-label">{Boolean(val) ? '已开启' : '已关闭'}</span>
            <input
              id={inputId}
              type="checkbox"
              role="switch"
              className="ext-switch"
              disabled={busy}
              checked={Boolean(val)}
              onChange={(e) => updateField(field.key, e.target.checked)}
            />
          </label>
        );

      case 'number':
        return (
          <input
            id={inputId}
            type="number"
            className="finput mono"
            disabled={busy}
            value={String(val ?? '')}
            min={field.min}
            max={field.max}
            step={field.step ?? 'any'}
            placeholder={field.placeholder ?? (field.default !== undefined ? String(field.default) : '')}
            onChange={(e) => updateField(field.key, e.target.value)}
          />
        );

      case 'select':
        return (
          <select
            id={inputId}
            className="ext-select"
            disabled={busy}
            value={String(val ?? '')}
            onChange={(e) => updateField(field.key, e.target.value)}
          >
            {!field.required && <option value="">（未指定 / 沿用默认）</option>}
            {(field.options ?? []).map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        );

      case 'multiselect': {
        const selected = new Set(Array.isArray(val) ? val.map(String) : []);
        const opts = field.options ?? [];
        return (
          <div className="ext-multiselect" role="group" aria-label={field.label}>
            {opts.map((opt) => {
              const checked = selected.has(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={busy}
                  className={`ext-chip-opt ${checked ? 'on' : ''}`}
                  title={opt.description}
                  onClick={() => {
                    const next = new Set(selected);
                    if (checked) next.delete(opt.value);
                    else next.add(opt.value);
                    updateField(field.key, Array.from(next));
                  }}
                >
                  {checked && <Icon name="check" className="ico-xs" />}
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        );
      }

      case 'string[]': {
        const text = String(val ?? '');
        const nonEmptyCount = text
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean).length;
        const rows = Math.min(10, Math.max(3, text.split(/\r?\n/).length));
        return (
          <div className="ext-multiline-wrap">
            <textarea
              id={inputId}
              className="ftextarea mono ext-textarea-resize"
              rows={rows}
              disabled={busy}
              value={text}
              placeholder={field.placeholder ?? '每行输入一项'}
              onChange={(e) => updateField(field.key, e.target.value)}
            />
            <div className="ext-textarea-bar">
              <span className="ext-textarea-hint">每行一项 · 当前 {nonEmptyCount} 项</span>
            </div>
          </div>
        );
      }

      case 'json': {
        const text = String(val ?? '');
        const rows = Math.min(12, Math.max(6, text.split(/\r?\n/).length));
        const check = formatJsonDraftValue(text);
        return (
          <div className="ext-multiline-wrap">
            <textarea
              id={inputId}
              className="ftextarea mono ext-textarea-resize ext-json-textarea"
              rows={rows}
              spellCheck={false}
              disabled={busy}
              value={text}
              placeholder={field.placeholder ?? '{\n  "key": "value"\n}'}
              onChange={(e) => updateField(field.key, e.target.value)}
            />
            <div className="ext-textarea-bar">
              <span className={`ext-json-status ${check.ok ? (check.empty ? 'is-empty' : 'is-valid') : 'is-invalid'}`}>
                {check.ok ? (check.empty ? '未填写（沿用默认）' : 'JSON 格式有效') : 'JSON 语法有误'}
              </span>
              <button
                type="button"
                className="play-btn ext-json-fmt-btn"
                disabled={busy || !text.trim()}
                onClick={() => {
                  const formatted = formatJsonDraftValue(text);
                  if (!formatted.ok) {
                    setFieldErrors((prev) => ({ ...prev, [field.key]: formatted.error }));
                    return;
                  }
                  updateField(field.key, formatted.text);
                }}
              >
                <Icon name="code" className="ico-xs" />
                <span>格式化 JSON</span>
              </button>
            </div>
          </div>
        );
      }

      case 'string':
      default: {
        if (field.secret) {
          const shown = Boolean(revealedSecrets[field.key]);
          return (
            <div className="finput-suffix">
              <input
                id={inputId}
                type={shown ? 'text' : 'password'}
                className="finput mono"
                disabled={busy}
                autoComplete="off"
                value={String(val ?? '')}
                placeholder={field.placeholder ?? '输入敏感配置值'}
                onChange={(e) => updateField(field.key, e.target.value)}
              />
              <button
                type="button"
                className="icon-btn"
                aria-label={shown ? '隐藏敏感值' : '显示敏感值'}
                onClick={() =>
                  setRevealedSecrets((prev) => ({ ...prev, [field.key]: !prev[field.key] }))
                }
              >
                <Icon name={shown ? 'eyeOff' : 'eye'} className="ico-xs" />
              </button>
            </div>
          );
        }
        return (
          <input
            id={inputId}
            type="text"
            className="finput"
            disabled={busy}
            value={String(val ?? '')}
            placeholder={field.placeholder ?? (field.default !== undefined ? String(field.default) : '')}
            onChange={(e) => updateField(field.key, e.target.value)}
          />
        );
      }
    }
  };

  if (loading || (config && config.pluginId !== pluginId)) {
    return <div className="ext-empty-hint">正在载入插件配置…</div>;
  }

  if (loadError) {
    return (
      <div className="form-err" role="alert">
        <div>读取插件配置失败：{loadError}</div>
        <button type="button" className="play-btn" style={{ marginTop: 8 }} onClick={() => void onReloadConfig()}>
          重试
        </button>
      </div>
    );
  }

  if (!config || !config.schema || config.schema.fields.length === 0) {
    return <div className="ext-empty-hint">该插件未声明可配置参数 Schema。</div>;
  }

  const activeFile = scope === 'project' ? config.projectFile : config.globalFile;

  return (
    <div className="ext-config-form">
      <SettingsScope scope={scope} globalFile={config.globalFile} projectFile={config.projectFile}
        onChange={requestScopeSwitch} busy={busy} overridden={!sameConfigFile && Object.keys(config.project).length > 0}>
        {dirty && <span className="ext-dirty-pill">有未保存修改</span>}
      </SettingsScope>

      {config.schema.description && (
        <p className="ext-section-desc">{config.schema.description}</p>
      )}

      {groups.map((grp) => (
        <div key={grp.group} className="ext-cfg-group">
          <div className="ext-cfg-group-head">
            <strong>{grp.group}</strong>
            <span className="ext-count">{grp.fields.length} 项</span>
          </div>
          <div className="ext-fields-grid">
            {grp.fields.map((field) => {
              const errMsg = fieldErrors[field.key];
              const overridden = Object.hasOwn(draft, field.key);
              const isFullWidth =
                field.type === 'json' ||
                field.type === 'string[]' ||
                field.type === 'multiselect' ||
                field.secret === true ||
                (field.type === 'string' && (field.description?.length ?? 0) > 42);
              return (
                <div key={field.key} className={`ffield ${isFullWidth ? 'is-full' : ''}`}>
                  <div className="flabel-row">
                    <label htmlFor={`plugin-cfg-${pluginId}-${field.key}`}>
                      {field.label}
                      {field.required && <span className="ext-req">*</span>}
                      {field.secret && <span className="tagv" style={{ marginLeft: 6 }}>secret</span>}
                    </label>
                    {scope === 'project' && overridden ? (
                      <button type="button" className="scope-field" disabled={busy}
                        onClick={() => {
                          const next = { ...draft };
                          delete next[field.key];
                          setDraft(next);
                          setFieldErrors({});
                          setSubmitError('');
                        }}>改为继承全局</button>
                    ) : <span className="ext-field-meta mono">
                      {scope === 'project' ? '继承全局' : Object.hasOwn(config.project, field.key) ? '项目覆盖' : overridden ? '已配置' : '默认'}
                    </span>}
                  </div>
                  {renderFieldInput(field)}
                  {field.description && <div className="ext-field-desc">{field.description}</div>}
                  {errMsg && <div className="ext-field-err" role="alert">{errMsg}</div>}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {submitError && <div className="form-err" role="alert">{submitError}</div>}

      <div className="ext-config-actions">
        <button
          type="button"
          className="send-pill"
          disabled={busy || !dirty || !activeFile}
          onClick={() => void handleSave()}
        >
          <Icon name="check" className="ico-xs" />
          <span>{busy ? '保存中…' : `保存到${scope === 'project' ? '项目' : '全局'}`}</span>
        </button>
        <button
          type="button"
          className="play-btn"
          disabled={busy || !dirty}
          onClick={() => applyScopeSwitch(scope)}
        >
          撤销修改
        </button>
        <span style={{ flex: 1 }} />
        <button
          type="button"
          className="play-btn ext-danger-btn"
          disabled={busy || !activeFile || !Object.keys(config[scope]).length}
          onClick={() => setConfirmReset(true)}
        >
          {scope === 'project' ? '全部继承全局' : '恢复默认'}
        </button>
      </div>

      {pendingScope && (
        <Dialog nested title="切换作用域前有未保存修改" onClose={() => setPendingScope(null)}>
          <div className="modal-head"><strong>放弃未保存的插件配置？</strong></div>
          <div className="modal-body">
            <p>切换到「{pendingScope === 'project' ? '当前项目' : '全局默认'}」将丢弃当前表单中的未保存修改。</p>
            <div className="discard-actions">
              <button type="button" className="play-btn" data-initial-focus onClick={() => setPendingScope(null)}>
                继续编辑
              </button>
              <button type="button" className="play-btn" onClick={() => applyScopeSwitch(pendingScope)}>
                放弃并切换
              </button>
            </div>
          </div>
        </Dialog>
      )}

      {confirmReset && (
        <Dialog nested title="恢复默认插件配置" onClose={() => setConfirmReset(false)}>
          <div className="modal-head"><strong>确认恢复默认？</strong></div>
          <div className="modal-body">
            <p>
              将清空插件 <code>{pluginId}</code> 的「{scope === 'project' ? '当前项目' : '全局默认'}」覆盖项，并立即重载生效。
            </p>
            <div className="discard-actions">
              <button type="button" className="play-btn" data-initial-focus onClick={() => setConfirmReset(false)}>
                取消
              </button>
              <button type="button" className="play-btn ext-danger-btn" onClick={() => void handleResetScope()}>
                {scope === 'project' ? '确认继承全局' : '确认恢复默认'}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
