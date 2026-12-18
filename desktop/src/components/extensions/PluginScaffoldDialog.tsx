import React, { useState } from 'react';
import { Dialog } from '../Dialog';
import { Icon } from '../Icons';
import { validatePluginScaffoldId } from './configDraft';
import type { CreatePluginScaffoldOptions, PluginScaffoldTemplate } from '../../types/bridge';

export interface PluginScaffoldDialogProps {
  busy: boolean;
  onClose: () => void;
  onCreate: (options: CreatePluginScaffoldOptions) => Promise<void>;
}

const TEMPLATES: Array<{
  id: PluginScaffoldTemplate;
  label: string;
  desc: string;
}> = [
  {
    id: 'personalize',
    label: '个性化配置 + 面板',
    desc: '包含配置 Schema、全局/项目覆盖读取、声明式详情卡片与快捷操作按钮。',
  },
  {
    id: 'tool-command',
    label: '业务工具 + 斜杠命令',
    desc: '注册延迟激活的 Capability 工具与可试运行的 `/` 自定义命令。',
  },
  {
    id: 'model-hook',
    label: '模型切换与事件钩子',
    desc: '监听模型方案切换与运行态事件，按策略动态调整运行参数。',
  },
  {
    id: 'minimal',
    label: '最小空白骨架',
    desc: '仅包含基础元信息与生命周期清理函数，便于从零自由定制。',
  },
];

export function PluginScaffoldDialog({
  busy,
  onClose,
  onCreate,
}: PluginScaffoldDialogProps) {
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [scope, setScope] = useState<'project' | 'global'>('project');
  const [template, setTemplate] = useState<PluginScaffoldTemplate>('personalize');
  const [error, setError] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const idErr = validatePluginScaffoldId(id);
    if (idErr) {
      setError(idErr);
      return;
    }
    setError('');
    try {
      await onCreate({
        id: id.trim(),
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        scope,
        template,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Dialog nested title="新建自定义插件" className="settings-card" onClose={() => { if (!busy) onClose(); }}>
      <div className="modal-head">
        <strong>新建自定义插件</strong>
        <span style={{ flex: 1 }} />
        <button type="button" className="icon-btn" aria-label="关闭" disabled={busy} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <form className="modal-body" onSubmit={(e) => void handleSubmit(e)}>
        <div className="fsec">
          <div className="fgrid-2">
            <div className="ffield">
              <label htmlFor="scaffold-plugin-id">
                插件 ID <span className="ext-req">*</span>
              </label>
              <input
                id="scaffold-plugin-id"
                type="text"
                className="finput mono"
                data-initial-focus
                disabled={busy}
                placeholder="例如 my-workflow-kit"
                value={id}
                onChange={(e) => {
                  setId(e.target.value);
                  if (error) setError('');
                }}
              />
            </div>
            <div className="ffield">
              <label htmlFor="scaffold-plugin-name">显示名称</label>
              <input
                id="scaffold-plugin-name"
                type="text"
                className="finput"
                disabled={busy}
                placeholder="默认同插件 ID"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </div>
          </div>

          <div className="ffield">
            <label htmlFor="scaffold-plugin-desc">简介说明</label>
            <input
              id="scaffold-plugin-desc"
              type="text"
              className="finput"
              disabled={busy}
              placeholder="简述这个插件为你提供的工具、命令或个性化能力"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="ffield">
            <label>创建位置</label>
            <div className="ext-scope-switch" role="radiogroup" aria-label="插件创建位置">
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'project'}
                className={`scope-btn ${scope === 'project' ? 'on' : ''}`}
                disabled={busy}
                onClick={() => setScope('project')}
              >
                当前项目 (.clawminions/plugins/)
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={scope === 'global'}
                className={`scope-btn ${scope === 'global' ? 'on' : ''}`}
                disabled={busy}
                onClick={() => setScope('global')}
              >
                全局用户目录 (~/.clawminions/plugins/)
              </button>
            </div>
          </div>
        </div>

        <div className="fsec">
          <div className="fsec-head"><strong>选择起始模板</strong></div>
          <div className="ext-template-grid" role="radiogroup" aria-label="插件起始模板">
            {TEMPLATES.map((tpl) => {
              const active = template === tpl.id;
              return (
                <button
                  key={tpl.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  className={`ext-template-card ${active ? 'on' : ''}`}
                  onClick={() => setTemplate(tpl.id)}
                >
                  <div className="ext-template-head">
                    <strong>{tpl.label}</strong>
                    <span className="tagv mono">{tpl.id}</span>
                  </div>
                  <p>{tpl.desc}</p>
                </button>
              );
            })}
          </div>
        </div>

        {error && <div className="form-err" role="alert">{error}</div>}

        <div className="discard-actions">
          <button type="button" className="play-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button type="submit" className="send-pill" disabled={busy}>
            <Icon name="plus" className="ico-xs" />
            <span>{busy ? '正在生成…' : '创建并加载插件'}</span>
          </button>
        </div>
      </form>
    </Dialog>
  );
}
