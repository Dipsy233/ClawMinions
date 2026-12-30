import { useEffect, useRef, useState } from 'react';
import { Dialog } from '../../ui/Dialog';
import { DEFAULT_SETTINGS_SCOPE, SettingsScope } from '../settings/SettingsScope';
import { useWorkspaceSession } from '../sessions/WorkspaceSessionContext';
import { transport } from '../../bridge/transport';
import type { ResourceSettings, SettingsScopeId } from '../../bridge/types';

export interface ResourceTarget { kind: 'plugin' | 'mcp' | 'skill'; id: string }
export type ToggleResource = (kind: ResourceTarget['kind'], id: string, enabled: boolean, scope: SettingsScopeId | 'inherit') => Promise<void>;

export function ResourceScopeDialog({ target, onClose, onToggle }: {
  target: ResourceTarget;
  onClose: () => void;
  onToggle: ToggleResource;
}) {
  const { activeWorkspaceKey } = useWorkspaceSession();
  const [settings, setSettings] = useState<ResourceSettings>();
  const [scope, setScope] = useState<SettingsScopeId>(DEFAULT_SETTINGS_SCOPE);
  const autoScopeContext = useRef<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { kind, id } = target;
  const key = `${kind}:${id}`;
  useEffect(() => {
    let active = true;
    transport.getResourceSettings(activeWorkspaceKey).then(data => {
      if (!active) return;
      setSettings(data);
      const context = `${activeWorkspaceKey}\n${key}`;
      if (autoScopeContext.current !== context) {
        autoScopeContext.current = context;
        setScope(data.projectFile !== data.globalFile && data.project[key] !== undefined
          ? 'project' : DEFAULT_SETTINGS_SCOPE);
      }
    }).catch(err => { if (active) setError(String(err)); });
    return () => { active = false; };
  }, [activeWorkspaceKey, key]);
  const project = settings?.project[key];
  const global = settings?.global[key] ?? true;
  const effective = project ?? global;
  const save = async (targetScope: SettingsScopeId | 'inherit', enabled: boolean) => {
    setBusy(true);
    try {
      await onToggle(kind, id, enabled, targetScope);
      onClose();
    } catch (err) { setError(String(err)); }
    finally { setBusy(false); }
  };
  return <Dialog nested title="扩展启停设置" onClose={() => { if (!busy) onClose(); }}>
    <div className="modal-head"><strong>扩展启停设置 · {id}</strong></div>
    <div className="modal-body">
      {settings && <SettingsScope scope={scope} globalFile={settings.globalFile} projectFile={settings.projectFile}
        onChange={setScope} busy={busy} overridden={project !== undefined}
        detail={`${project === undefined ? '继承全局' : '当前项目'} · ${effective ? '已启用' : '已禁用'}（全局${global ? '启用' : '禁用'}）`} />}
      {error && <div role="alert" className="form-err">{error}</div>}
      <div className="compact-actions">
        <button className="play-btn" data-initial-focus disabled={busy} onClick={onClose}>取消</button>
        <span style={{ flex: 1 }} />
        {settings && <>
          {scope === 'project' && <button className="play-btn" disabled={busy || project === undefined}
            onClick={() => void save('inherit', global)}>继承全局</button>}
          {[false, true].map(enabled => <button key={String(enabled)} className={enabled === effective ? 'play-btn' : 'send-pill'}
            disabled={busy || settings[scope][key] === enabled} onClick={() => void save(scope, enabled)}>
            {scope === 'project' ? '项目' : '全局'}{enabled ? '启用' : '禁用'}
          </button>)}
        </>}
      </div>
    </div>
  </Dialog>;
}
