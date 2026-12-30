import React from 'react';
import { DESKTOP_SLASH_COMMANDS } from './slashCommands';
import type { PluginCommandInfo } from '../bridge/types';

export interface HelpModalBodyProps {
  pluginCommands: PluginCommandInfo[];
  onClose: () => void;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
}

export function HelpModalBody({
  pluginCommands,
  onClose,
  onRunSlashCommand,
}: HelpModalBodyProps) {
  return (
    <>
      <div className="d mono" style={{ fontSize: 'var(--text-xs)' }}>
        在输入框键入 <code>/</code> 实时弹出候选，支持 ↑↓ 选择、Tab 补全、Enter 执行；点击下方条目可直接执行：
      </div>
      {DESKTOP_SLASH_COMMANDS.map((c) => (
        <button
          key={c.name}
          className="modal-row"
          onClick={() => {
            onClose();
            void onRunSlashCommand(`/${c.name}`);
          }}
        >
          <div className="grow">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <code className="y">/{c.name}</code>
              {c.argHint && <span className="d mono" style={{ fontSize: 'var(--text-xs)' }}>{c.argHint}</span>}
              {c.aliases?.length ? (
                <span className="tagv">{c.aliases.map((a) => `/${a}`).join(', ')}</span>
              ) : null}
            </div>
            <div className="sub">{c.desc}</div>
          </div>
        </button>
      ))}
      {pluginCommands.length > 0 && (
        <>
          <div className="d mono" style={{ fontSize: 'var(--text-xs)', marginTop: 6 }}>
            插件注册命令 ({pluginCommands.length})
          </div>
          {pluginCommands.map((pc) => (
            <button
              key={pc.name}
              className="modal-row"
              onClick={() => {
                onClose();
                void onRunSlashCommand(`/${pc.name}`);
              }}
            >
              <div className="grow">
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <code className="b2">/{pc.name}</code>
                  {pc.argHint && <span className="d mono" style={{ fontSize: 'var(--text-xs)' }}>{pc.argHint}</span>}
                  {pc.group && <span className="tagv">{pc.group}</span>}
                  <span className="tagv">{pc.pluginId ? `plugin:${pc.pluginId}` : 'plugin'}</span>
                </div>
                <div className="sub">{pc.description}</div>
              </div>
            </button>
          ))}
        </>
      )}
    </>
  );
}
