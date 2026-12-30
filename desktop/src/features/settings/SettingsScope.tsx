import { useState, type ReactNode } from 'react';
import { Icon } from '@claw-web/components/Icons';
import type { SettingsScopeId } from '../../bridge/types';

export const DEFAULT_SETTINGS_SCOPE: SettingsScopeId = 'global';

/** The write target and the effective layer are independent (a project can mask a global edit). */
export function SettingsScope({ scope, onChange, globalFile, projectFile, overridden, busy, children, detail }: {
  scope: SettingsScopeId;
  onChange: (scope: SettingsScopeId) => void;
  globalFile?: string;
  projectFile?: string;
  overridden: boolean;
  busy?: boolean;
  children?: ReactNode;
  detail?: ReactNode;
}) {
  const [showPath, setShowPath] = useState(false);
  const projectAvailable = Boolean(projectFile && projectFile !== globalFile);
  const target = scope === 'project' ? projectFile : globalFile;
  return (
    <section className="settings-scope" aria-label="设置作用域">
      <div className="scope-controls" role="group" aria-label="保存位置">
        <div className="settings-choices">
          {(['project', 'global'] as const).map(key => (
            <button type="button" key={key}
              aria-pressed={scope === key} disabled={busy || (key === 'project' ? !projectAvailable : !globalFile)}
              onClick={() => { if (scope !== key) onChange(key); }}>
              {key === 'project' ? '当前项目' : '全局默认'}
            </button>
          ))}
        </div>
        <span className="grow" />{children}
      </div>
      <button type="button" className="scope-source" aria-expanded={showPath} title="查看保存位置"
        onClick={() => setShowPath(show => !show)}>
        {detail ?? (!projectAvailable ? '适用于所有项目' : overridden
          ? '项目设置优先，其他选项继承全局' : '当前项目继承全局')}
        <Icon name={showPath ? 'down' : 'right'} />
      </button>
      <code className="scope-target" hidden={!showPath}>{target ?? '位置不可用'}</code>
    </section>
  );
}
