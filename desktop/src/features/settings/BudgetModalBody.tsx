import { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog';
import { DEFAULT_SETTINGS_SCOPE, SettingsScope } from './SettingsScope';
import { useWorkspaceSession } from '../sessions/WorkspaceSessionContext';
import { transport, isTauriRuntime } from '../../bridge/transport';
import type { LimitsConfig, LimitsSettings, SettingsScopeId } from '../../bridge/types';

const fields = [
  { key: 'maxRetries', id: 'max-retries', label: '最大重试次数', min: 0, fallback: 2, unit: '次' },
  { key: 'requestTimeoutMs', id: 'req-timeout', label: '单次请求超时', min: 5, fallback: 300, unit: '秒' },
  { key: 'streamIdleTimeoutMs', id: 'idle-timeout', label: '流式空闲超时', min: 5, fallback: 90, unit: '秒' },
  { key: 'retryBaseDelayMs', id: 'retry-base', label: '首次重试退避', min: 100, fallback: 1000, unit: 'ms' },
  { key: 'maxRetryDelayMs', id: 'retry-max', label: '最大退避等待', min: 1, fallback: 30, unit: '秒' },
  { key: 'maxTokens', id: 'max-tokens', label: 'Token 上限（0=不限）', min: 0, fallback: 0, unit: '' },
  { key: 'maxConcurrent', id: 'max-conc', label: '最大并发请求', min: 1, fallback: 5, unit: '' },
  { key: 'maxMinions', id: 'max-minions', label: '成员上限（0=不限）', min: 0, fallback: 0, unit: '' },
  { key: 'maxSteps', id: 'max-steps', label: '单次唤醒最大步数', min: 0, fallback: 0, unit: '' },
  { key: 'maxTurns', id: 'max-turns', label: '全局最大唤醒轮次', min: 0, fallback: 0, unit: '' },
] as const;

type Field = typeof fields[number];
const flatten = (layer: LimitsConfig) => ({ ...layer, ...layer.limits });

export interface BudgetModalBodyProps {
  limits: LimitsConfig;
  busy: boolean;
  setBusy: (v: boolean) => void;
  setError: (v: string) => void;
  onDirtyChange: (dirty: boolean) => void;
  onUpdateLimits: (patch: LimitsConfig, persist: boolean, scope: SettingsScopeId, reset?: boolean, unset?: string[]) => Promise<void>;
  onSaved: () => void;
}

export function BudgetModalBody({ limits, busy, setBusy, setError, onDirtyChange, onUpdateLimits, onSaved }: BudgetModalBodyProps) {
  const { activeWorkspaceKey, activeWorkspaceKeyRef } = useWorkspaceSession();
  const [settings, setSettings] = useState<LimitsSettings>();
  const autoScopeWorkspace = useRef<string | null>(null);
  const [scope, setScope] = useState<SettingsScopeId>(DEFAULT_SETTINGS_SCOPE);
  const [draft, setDraft] = useState<Partial<Record<Field['key'], string>>>({});
  const [pending, setPending] = useState<SettingsScopeId | 'inherit'>();
  const [ready, setReady] = useState(!isTauriRuntime());
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    transport.getLimitsSettings(activeWorkspaceKey).then(data => {
      if (!active) return;
      setSettings(data);
      if (autoScopeWorkspace.current !== activeWorkspaceKey) {
        autoScopeWorkspace.current = activeWorkspaceKey;
        setScope(data.projectFile !== data.globalFile && Object.keys(data.project).length > 0 ? 'project' : DEFAULT_SETTINGS_SCOPE);
        setDraft({});
      }
      setReady(true);
    }).catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [activeWorkspaceKey, setError]);

  const project = flatten(settings?.project ?? {});
  const baseline = settings
    ? { ...flatten(settings.global), ...(scope === 'project' ? project : {}) }
    : flatten(limits);
  const initial = ({ key, fallback, unit }: Field) => String((baseline[key] ?? fallback * (unit === '秒' ? 1000 : 1)) / (unit === '秒' ? 1000 : 1));
  const inheritedInitial = ({ key, fallback, unit }: Field) => {
    const global = settings ? flatten(settings.global)[key] : undefined;
    return String((global ?? fallback * (unit === '秒' ? 1000 : 1)) / (unit === '秒' ? 1000 : 1));
  };
  const changed = fields.filter(f => {
    const value = draft[f.key];
    if (value === undefined) return false;
    if (value.trim() === '') return scope === 'project' && project[f.key] !== undefined;
    return value !== initial(f);
  });
  const dirty = changed.length > 0;
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);

  const save = async (persist: boolean, reset = false) => {
    if (busy || !ready || (persist && !settings)) return;
    setError('');
    const patch: LimitsConfig = {};
    const unset: string[] = [];
    // Never materialize inherited or untouched options (including custom warning limits).
    for (const { key, label, min, unit } of reset ? [] : changed) {
      const raw = draft[key]!;
      if (!raw.trim()) {
        if (persist && scope === 'project' && project[key] !== undefined) {
          unset.push(['maxTokens', 'maxConcurrent', 'maxMinions', 'maxTurns'].includes(key) ? `limits.${key}` : key);
        }
        continue;
      }
      const value = Number(raw);
      const scaled = value * (unit === '秒' ? 1000 : 1);
      if (!raw.trim() || !Number.isSafeInteger(scaled) || value < min || (key === 'maxRetries' && value > 20)) {
        setError(`请检查「${label}」，最小值为 ${min}${key === 'maxRetries' ? '，最大值为 20' : ''}。`);
        return;
      }
      if (key === 'maxTokens' || key === 'maxConcurrent' || key === 'maxMinions' || key === 'maxTurns') {
        patch.limits ??= {};
        patch.limits[key] = scaled;
      } else patch[key] = scaled;
    }
    setBusy(true);
    try {
      await onUpdateLimits(patch, persist, scope, reset, unset.length ? unset : undefined);
      if (activeWorkspaceKeyRef.current === activeWorkspaceKey) onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  const renderField = (field: Field) => {
    const { id, key, label, min, unit } = field;
    return <div key={id} className="ffield">
      <label htmlFor={`set-${id}`} title={key}>{label}</label>
      <div className="finput-suffix">
        <input id={`set-${id}`} className="finput mono" type="number" min={min} max={key === 'maxRetries' ? 20 : undefined}
          step={unit === '秒' ? 0.001 : 1} disabled={busy}
          value={draft[key] ?? (scope === 'project' ? (project[key] === undefined ? '' : String(project[key] / (unit === '秒' ? 1000 : 1))) : initial(field))}
          placeholder={scope === 'project' && (project[key] === undefined || draft[key]?.trim() === '') ? inheritedInitial(field) : undefined}
          onChange={e => setDraft({ ...draft, [key]: e.target.value })} />
        {unit && <span className="d">{unit}</span>}
      </div>
      {scope === 'global' && project[key] !== undefined && <span className="compact-note">项目另有设置</span>}
    </div>;
  };
  const changeScope = (next: SettingsScopeId) => { setScope(next); setDraft({}); setError(''); };
  if (!ready) return null;
  return <>
    <div className="modal-body">
    {settings && <SettingsScope scope={scope} globalFile={settings.globalFile} projectFile={settings.projectFile}
      busy={busy} overridden={Object.keys(settings.project).length > 0} onChange={next => dirty ? setPending(next) : changeScope(next)}>
      {scope === 'project' && <button className="play-btn" disabled={busy || !Object.keys(settings.project).length} onClick={() => setPending('inherit')}>全部继承全局</button>}
    </SettingsScope>}
    {settings && scope === 'project' && <div className="compact-note budget-inherit">留空即继承全局，灰字为继承值。</div>}
    <div className="fsec">
      <div className="fsec-head"><strong>请求超时与自动重试</strong><span style={{ flex: 1 }} />
        <button className="play-btn" disabled={busy} onClick={() => setDraft({ ...draft, ...Object.fromEntries(fields.slice(0, 5).map(f => [f.key, String(f.fallback)])) })}>恢复默认</button>
      </div>
      <div className="fgrid-3">{fields.slice(0, 3).map(renderField)}</div>
      <div className="fgrid-2">{fields.slice(3, 5).map(renderField)}</div>
      <div className="compact-note">重试次数填 0 关闭自动重试。</div>
    </div>
    <div className="fsec">
      <div className="fsec-head"><strong>预算与并发上限</strong></div>
      <div className="fgrid-3">{fields.slice(5, 8).map(renderField)}</div>
      <div className="compact-note">并发上限由所有成员共享，超出时自动排队。</div>
    </div>
    <details className="budget-advanced" key={scope} open={Boolean(baseline.maxSteps || baseline.maxTurns)}>
      <summary>高级运行限制</summary>
      <div className="fgrid-2">{fields.slice(8).map(renderField)}</div>
      <div className="fsec-head">
        <span className="compact-note" style={{ flex: 1 }}>填 0 表示不限。</span>
        <button className="play-btn" disabled={busy} onClick={() => setDraft({ ...draft, maxSteps: '0', maxTurns: '0' })}>恢复不限</button>
      </div>
    </details>
    </div>
    <div className="compact-actions settings-footer">
      <span className="compact-note" style={{ flex: 1 }}>{dirty ? `已修改 ${changed.length} 项` : '仅更新已修改的选项'}</span>
      <button className="play-btn" disabled={busy || !dirty} onClick={() => void save(false)}>仅本次生效</button>
      {settings && <button className="send-pill" disabled={busy || !dirty} onClick={() => void save(true)}>
        {scope === 'project' ? '保存项目设置' : '保存全局设置'}
      </button>}
    </div>
    {pending && <Dialog nested title="确认修改运行设置" onClose={() => setPending(undefined)}>
      <div className="modal-body">
        <p>{pending === 'inherit' ? '移除本项目 limits.json 中的全部运行设置（包括未在此处展示的选项）并放弃草稿？其他项目与全局设置不变。' : '切换保存位置会放弃当前修改。'}</p>
        <div className="discard-actions">
          <button className="play-btn" data-initial-focus onClick={() => setPending(undefined)}>继续编辑</button>
          <button className="play-btn" onClick={() => {
            setPending(undefined);
            if (pending === 'inherit') void save(true, true);
            else changeScope(pending);
          }}>{pending === 'inherit' ? '确认继承全局' : '放弃并切换'}</button>
        </div>
      </div>
    </Dialog>}
  </>;
}
