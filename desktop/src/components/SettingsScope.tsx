import type { ReactNode } from 'react';
import type { SettingsScopeId } from '../types/bridge';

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
  const projectAvailable = Boolean(projectFile && projectFile !== globalFile);
  const target = scope === 'project' ? projectFile : globalFile;
  return (
    <section className="settings-scope" aria-label="设置作用域">
      <div className="scope-controls" role="group" aria-label="保存位置">
        <strong>保存位置</strong>
        {(['project', 'global'] as const).map(key => (
          <button type="button" className={`play-btn ${scope === key ? 'active' : ''}`} key={key}
            aria-pressed={scope === key} disabled={busy || (key === 'project' ? !projectAvailable : !globalFile)}
            onClick={() => { if (scope !== key) onChange(key); }}>
            {key === 'project' ? '当前项目' : '全局默认'}
          </button>
        ))}
        <span className="grow" />{children}
      </div>
      <code className="scope-target" title={target}>{target ?? '位置不可用'}</code>
      <div className="scope-source">生效来源：{detail ?? (!projectAvailable ? '全局默认' : overridden
        ? '项目覆盖优先，其他选项继承全局' : '当前项目继承全局')}</div>
    </section>
  );
}
