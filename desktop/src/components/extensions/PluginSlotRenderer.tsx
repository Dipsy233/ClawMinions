import React, { useState } from 'react';
import { Icon } from '../Icons';
import { isValidHexAccent, readStoredCustomAccent, saveCustomAccent } from '../../lib/theme';
import type { PluginUiContribution } from '../../types/bridge';

export interface PluginSlotRendererProps {
  contributions: PluginUiContribution[];
  compact?: boolean;
  disabled?: boolean;
  onRunCommand: (command: string, args?: string) => Promise<void>;
  onNotify?: (msg: string, err?: boolean) => void;
}

/**
 * Safe declarative UI renderer for plugin-contributed cards, quick actions, and theme accents.
 * Never executes arbitrary scripts or raw HTML; all interactions go through validated commands or CSS variables.
 */
export function PluginSlotRenderer({
  contributions,
  compact = false,
  disabled = false,
  onRunCommand,
  onNotify,
}: PluginSlotRendererProps) {
  const [runningId, setRunningId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [activeAccent, setActiveAccent] = useState<string | null>(() => readStoredCustomAccent());

  if (contributions.length === 0) return null;

  const handleAction = async (
    item: Extract<PluginUiContribution, { kind: 'action' }>,
  ) => {
    if (disabled || runningId) return;
    if (item.confirm && confirmingId !== item.id) {
      setConfirmingId(item.id);
      return;
    }
    setConfirmingId(null);
    setRunningId(item.id);
    try {
      await onRunCommand(item.command, item.defaultArgs);
    } finally {
      setRunningId(null);
    }
  };

  const handleThemeApply = (item: Extract<PluginUiContribution, { kind: 'theme' }>) => {
    if (!isValidHexAccent(item.accent)) {
      onNotify?.(`主题色格式无效：${item.accent}`, true);
      return;
    }
    const next = activeAccent?.toLowerCase() === item.accent.trim().toLowerCase() ? null : item.accent.trim();
    saveCustomAccent(next);
    setActiveAccent(next);
    onNotify?.(next ? `已应用插件主题强调色「${item.label}」(${next})` : '已恢复工作台默认强调色');
  };

  if (compact) {
    return (
      <div className="ext-slot-strip" role="region" aria-label="插件快捷扩展">
        {contributions.map((item) => {
          if (item.kind === 'card') {
            const toneClass = item.tone && item.tone !== 'default' ? `is-${item.tone}` : '';
            return (
              <span
                key={`${item.pluginId}:${item.id}`}
                className={`ext-badge-pill ${toneClass}`}
                title={item.description || item.title}
              >
                <span>{item.title}</span>
                {item.badge && <strong>{item.badge}</strong>}
              </span>
            );
          }
          if (item.kind === 'action') {
            const isConfirm = confirmingId === item.id;
            const isBusy = runningId === item.id;
            return (
              <button
                key={`${item.pluginId}:${item.id}`}
                type="button"
                className={`play-btn ext-slot-action-btn ${isConfirm ? 'is-confirm' : ''}`}
                disabled={disabled || Boolean(runningId)}
                title={item.description || `执行 /${item.command}`}
                onClick={() => void handleAction(item)}
              >
                <Icon name="terminal" className="ico-xs" />
                <span>{isBusy ? '执行中…' : isConfirm ? `确认 ${item.label}` : item.label}</span>
              </button>
            );
          }
          const validColor = isValidHexAccent(item.accent);
          const isApplied = validColor && activeAccent?.toLowerCase() === item.accent.trim().toLowerCase();
          return (
            <button
              key={`${item.pluginId}:${item.id}`}
              type="button"
              className={`play-btn ext-slot-theme-btn ${isApplied ? 'active' : ''}`}
              disabled={!validColor}
              title={item.description || `应用主题色 ${item.accent}`}
              onClick={() => handleThemeApply(item)}
            >
              <i className="ext-swatch" style={{ background: validColor ? item.accent : 'var(--dim)' }} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div className="ext-slot-grid">
      {contributions.map((item) => {
        if (item.kind === 'card') {
          const toneClass = item.tone && item.tone !== 'default' ? `is-${item.tone}` : '';
          return (
            <div key={`${item.pluginId}:${item.id}`} className={`ext-slot-card ${toneClass}`}>
              <div className="ext-slot-card-head">
                <strong>{item.title}</strong>
                {item.badge && <span className="ext-pill">{item.badge}</span>}
              </div>
              {item.description && <p className="ext-slot-desc">{item.description}</p>}
              {item.items && item.items.length > 0 && (
                <dl className="ext-slot-kv">
                  {item.items.map((kv, idx) => (
                    <div key={`${kv.label}-${idx}`} className="ext-slot-kv-row">
                      <dt>{kv.label}</dt>
                      <dd>{kv.value}</dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          );
        }

        if (item.kind === 'action') {
          const isConfirm = confirmingId === item.id;
          const isBusy = runningId === item.id;
          return (
            <div key={`${item.pluginId}:${item.id}`} className="ext-slot-card is-action">
              <div className="ext-slot-card-head">
                <strong>{item.label}</strong>
                <code className="d">/{item.command}{item.defaultArgs ? ` ${item.defaultArgs}` : ''}</code>
              </div>
              {item.description && <p className="ext-slot-desc">{item.description}</p>}
              <div className="ext-slot-card-foot">
                <button
                  type="button"
                  className={`play-btn ${isConfirm ? 'is-confirm' : ''}`}
                  disabled={disabled || Boolean(runningId)}
                  onClick={() => void handleAction(item)}
                >
                  <Icon name="play" className="ico-xs" />
                  <span>{isBusy ? '执行中…' : isConfirm ? '再次点击确认执行' : '执行操作'}</span>
                </button>
                {isConfirm && (
                  <button
                    type="button"
                    className="play-btn"
                    onClick={() => setConfirmingId(null)}
                  >
                    取消
                  </button>
                )}
              </div>
            </div>
          );
        }

        const validColor = isValidHexAccent(item.accent);
        const isApplied = validColor && activeAccent?.toLowerCase() === item.accent.trim().toLowerCase();
        return (
          <div key={`${item.pluginId}:${item.id}`} className="ext-slot-card is-theme">
            <div className="ext-slot-card-head">
              <span className="ext-theme-title">
                <i className="ext-swatch" style={{ background: validColor ? item.accent : 'var(--dim)' }} />
                <strong>{item.label}</strong>
              </span>
              <code className="d">{item.accent}</code>
            </div>
            {item.description && <p className="ext-slot-desc">{item.description}</p>}
            <div className="ext-slot-card-foot">
              <button
                type="button"
                className={`play-btn ${isApplied ? 'active' : ''}`}
                disabled={!validColor}
                onClick={() => handleThemeApply(item)}
              >
                <Icon name="palette" className="ico-xs" />
                <span>{isApplied ? '已应用（点击还原）' : '应用强调色'}</span>
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
