import { Dialog } from './Dialog';
import { DEFAULT_SETTINGS_SCOPE, SettingsScope } from './SettingsScope';
import { useWorkspaceSession } from '../hooks/WorkspaceSessionContext';
import { useEffect, useRef, useState } from 'react';
import { transport, isTauriRuntime } from '../lib/transport';
import type { CompactConfig, CompactSettings } from '../types/bridge';
import { Icon } from './Icons';

const defaults: CompactConfig = { enabled: true, thresholdPercent: 90, maxRequests: 0 };
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function CompactModal({
  onClose,
  onSaved,
  members = [],
  defaultTargetId,
  onCompactNow,
}: {
  onClose: () => void;
  onSaved: (text: string, err?: boolean) => void;
  members?: Array<{ id: string; name: string; status?: string }>;
  defaultTargetId?: string;
  onCompactNow?: (targetId: string, resumeAfter?: boolean) => Promise<void>;
}) {
  const { activeWorkspaceKey, activeWorkspaceKeyRef } = useWorkspaceSession();
  const [settings, setSettings] = useState<CompactSettings>();
  const initializedWorkspace = useRef<string | null>(null);
  const autoScopeWorkspace = useRef<string | null>(null);
  const [scope, setScope] = useState<'global' | 'project'>(DEFAULT_SETTINGS_SCOPE);
  const [draft, setDraft] = useState<Partial<CompactConfig>>({});
  const [busy, setBusy] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const liveMembers = members.filter((m) => m.status !== 'retired');
  const [selectedMemberId, setSelectedMemberId] = useState<string>(
    defaultTargetId && liveMembers.some((m) => m.id === defaultTargetId)
      ? defaultTargetId
      : (liveMembers[0]?.id ?? ''),
  );
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'close' | 'global' | 'project' | null>(null);
  const dirty = Boolean(settings) && JSON.stringify(draft) !== JSON.stringify(settings?.[scope] ?? {});
  const leave = (action: 'close' | 'global' | 'project') => {
    if (busy) return;
    if (action === 'close') onClose();
    else { setScope(action); setDraft(settings?.[action] ?? {}); setError(''); }
  };
  const requestLeave = (action: 'close' | 'global' | 'project') => {
    if (busy) return;
    if (dirty) setPending(action);
    else leave(action);
  };
  const project = scope === 'project';
  const value = { ...defaults, ...settings?.global, ...draft };
  const valid = Number.isInteger(value.thresholdPercent) && value.thresholdPercent >= 1 && value.thresholdPercent <= 100
    && Number.isSafeInteger(value.maxRequests) && value.maxRequests >= 0;

  useEffect(() => {
    if (initializedWorkspace.current !== activeWorkspaceKey) {
      initializedWorkspace.current = activeWorkspaceKey;
      autoScopeWorkspace.current = null;
      setScope(DEFAULT_SETTINGS_SCOPE);
    }
    let active = true;
    if (!isTauriRuntime()) {
      setError('请在桌面应用中打开工作区后配置上下文压缩。');
      return;
    }
    transport.getCompactConfig(activeWorkspaceKey).then(data => {
      if (!active) return;
      setSettings(data);
      if (autoScopeWorkspace.current !== activeWorkspaceKey) {
        autoScopeWorkspace.current = activeWorkspaceKey;
        const initialScope = data.projectFile !== data.globalFile && Object.keys(data.project).length > 0 ? 'project' : DEFAULT_SETTINGS_SCOPE;
        setScope(initialScope);
        setDraft(data[initialScope]);
      }
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, [activeWorkspaceKey]);

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await transport.updateCompactConfig(scope, draft, activeWorkspaceKey);
      if (activeWorkspaceKeyRef.current !== activeWorkspaceKey) return;
      onSaved(`${project ? '项目' : '全局'}压缩设置已保存，将在成员下次唤醒时生效`);
      onClose();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <><Dialog title="上下文压缩" className="compact-settings" onClose={() => requestLeave('close')}>
        <div className="modal-head">
          <strong id="compact-title">上下文压缩</strong><code className="d">/compact config</code>
          <span style={{ flex: 1 }} />
          <button className="icon-btn" aria-label="关闭" disabled={busy || compacting} onClick={() => requestLeave('close')}><Icon name="x" /></button>
        </div>
        <div className="modal-body">
          {onCompactNow && liveMembers.length > 0 && (
            <div className="fsec" style={{ marginBottom: 4 }}>
              <div className="fsec-head">
                <strong>立即压缩当前会话成员</strong>
                <span className="d mono" style={{ fontSize: 11 }}>/compact [@成员]</span>
              </div>
              <div className="compact-actions" style={{ marginTop: 6 }}>
                <select
                  className="play-btn"
                  aria-label="选择要压缩上下文的成员"
                  value={selectedMemberId}
                  disabled={compacting}
                  onChange={(e) => setSelectedMemberId(e.target.value)}
                  style={{ flex: 1, minWidth: 160 }}
                >
                  {liveMembers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} ({m.id}){m.status === 'running' ? ' · 运行中' : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="send-pill"
                  disabled={compacting || !selectedMemberId}
                  onClick={async () => {
                    if (!selectedMemberId) return;
                    setCompacting(true);
                    try {
                      await onCompactNow(selectedMemberId);
                    } finally {
                      setCompacting(false);
                    }
                  }}
                >
                  {compacting ? '压缩中…' : '立即压缩'}
                </button>
              </div>
              <div className="compact-note">
                空闲成员会原地执行一次上下文总结；运行中成员将在当前步结束后自动压缩。
              </div>
            </div>
          )}
          {!settings && !error && <span role="status">正在读取压缩设置…</span>}
          {settings && <>
            <SettingsScope scope={scope} onChange={requestLeave} globalFile={settings.globalFile} projectFile={settings.projectFile}
              busy={busy} overridden={Object.keys(settings.project).length > 0}>
              <button className="play-btn" disabled={busy || (project && !Object.keys(draft).length)} onClick={() => setDraft(project ? {} : defaults)}>
                {project ? '全部继承全局' : '恢复默认值'}
              </button>
            </SettingsScope>
            <label className="modal-row">
              <div className="grow">自动压缩{project && draft.enabled === undefined && <small>继承</small>}
                <div className="sub">达到任一条件时，成员会尝试用一次模型请求总结早期历史。</div>
              </div>
              <input type="checkbox" role="switch" aria-label="自动压缩" checked={value.enabled} disabled={busy}
                onChange={e => setDraft({ ...draft, enabled: e.target.checked })} />
            </label>
            {(['thresholdPercent', 'maxRequests'] as const).map(key => {
              const percent = key === 'thresholdPercent';
              const title = percent ? '窗口占用阈值' : '累计请求次数';
              return <label className="modal-row" key={key}>
                <div className="grow">{title}{project && draft[key] === undefined && <small>继承</small>}
                  <div className="sub">{percent ? '按估算用量触发。需在模型配置中填写上下文窗口。' : '每个成员独立计数，成功压缩后清零。填 0 关闭次数触发。'}</div>
                </div>
                <input type="number" className="preview-url-input" aria-label={title} min={percent ? 1 : 0} max={percent ? 100 : undefined} step={1}
                  disabled={busy || !value.enabled} value={Number.isFinite(value[key]) ? value[key] : ''}
                  onChange={e => setDraft({ ...draft, [key]: e.target.valueAsNumber })} />
                <span>{percent ? '%' : '次'}</span>
              </label>;
            })}
            {!valid && <div role="alert" className="r">窗口阈值须为 1 到 100 的整数，请求次数须为非负整数。</div>}
            <div className="compact-actions">
              <span className="compact-note" style={{ flex: 1 }}>成员下次唤醒时生效</span>
              <button className="play-btn" disabled={busy} onClick={() => requestLeave('close')}>取消</button>
              <button className="send-pill" disabled={!dirty || !valid || busy} onClick={() => void save()}>{busy ? '保存中…' : project ? '保存项目设置' : '保存全局设置'}</button>
            </div>
          </>}
          {error && <div className="r" role="alert">{error}</div>}
        </div>
    </Dialog>
    {pending && <Dialog nested title="放弃未保存的压缩设置" onClose={() => setPending(null)}>
      <div className="modal-head"><strong>压缩设置尚未保存</strong></div>
      <div className="modal-body"><p>继续编辑可保留修改，放弃后将恢复已保存的设置。</p>
        <div className="discard-actions"><button className="play-btn" data-initial-focus onClick={() => setPending(null)}>继续编辑</button><button className="play-btn" onClick={() => { const action = pending; setPending(null); leave(action); }}>放弃修改</button></div>
      </div>
    </Dialog>}</>
  );
}
