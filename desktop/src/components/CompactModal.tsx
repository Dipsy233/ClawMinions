import { useEffect, useState } from 'react';
import { transport, isTauriRuntime } from '../lib/transport';
import type { CompactConfig, CompactSettings } from '../types/bridge';
import { Icon } from './Icons';

const defaults: CompactConfig = { enabled: true, thresholdPercent: 90, maxRequests: 0 };
const message = (err: unknown) => err instanceof Error ? err.message : String(err);

export function CompactModal({ onClose, onSaved }: { onClose: () => void; onSaved: (text: string) => void }) {
  const [settings, setSettings] = useState<CompactSettings>();
  const [scope, setScope] = useState<'global' | 'project'>('project');
  const [draft, setDraft] = useState<Partial<CompactConfig>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const project = scope === 'project';
  const value = { ...defaults, ...settings?.global, ...draft };
  const valid = Number.isInteger(value.thresholdPercent) && value.thresholdPercent >= 1 && value.thresholdPercent <= 100
    && Number.isSafeInteger(value.maxRequests) && value.maxRequests >= 0;

  useEffect(() => {
    let active = true;
    if (!isTauriRuntime()) {
      setError('请在桌面应用中打开工作区后配置上下文压缩。');
      return;
    }
    transport.getCompactConfig().then(data => {
      if (!active) return;
      const initial = data.projectFile === data.globalFile ? 'global' : 'project';
      setSettings(data);
      setScope(initial);
      setDraft(data[initial]);
    }).catch(err => { if (active) setError(message(err)); });
    return () => { active = false; };
  }, []);

  const save = async () => {
    if (!valid || busy) return;
    setBusy(true);
    setError('');
    try {
      await transport.updateCompactConfig(scope, draft);
      onSaved(`${project ? '项目' : '全局'}压缩设置已保存，将在成员下次唤醒时生效`);
      onClose();
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <section className="modal-card compact-settings" role="dialog" aria-modal="true" aria-labelledby="compact-title" onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <strong id="compact-title">上下文压缩</strong><code className="d">/compact</code>
          <span style={{ flex: 1 }} />
          <button className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}><Icon name="x" /></button>
        </div>
        <div className="modal-body">
          {!settings && !error && <span role="status">正在读取压缩设置…</span>}
          {settings && <>
            <div className="compact-actions">
              {(['project', 'global'] as const).map(key => (
                <button key={key} className={`play-btn ${scope === key ? 'active' : ''}`} aria-pressed={scope === key}
                  disabled={busy || (key === 'project' && settings.projectFile === settings.globalFile)}
                  onClick={() => { if (key !== scope) { setScope(key); setDraft(settings[key]); setError(''); } }}>
                  {key === 'project' ? '当前项目' : '全局默认'}
                </button>
              ))}
              <span style={{ flex: 1 }} />
              <button className="play-btn" disabled={busy} onClick={() => setDraft(project ? {} : defaults)}>
                {project ? '全部继承全局' : '恢复默认值'}
              </button>
            </div>
            <div className="compact-note">{project ? '仅修改当前项目。未单独设置的选项会跟随全局设置。' : '所有项目共享。项目单独设置的选项优先生效。'}</div>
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
            <div className="compact-note mono">{project ? settings.projectFile : settings.globalFile}</div>
            <div className="compact-actions">
              <span className="compact-note" style={{ flex: 1 }}>成员下次唤醒时生效</span>
              <button className="play-btn" disabled={busy} onClick={onClose}>取消</button>
              <button className="send-pill" disabled={!valid || busy} onClick={() => void save()}>{busy ? '保存中…' : project ? '保存项目设置' : '保存全局设置'}</button>
            </div>
          </>}
          {error && <div className="r" role="alert">{error}</div>}
        </div>
      </section>
    </div>
  );
}
