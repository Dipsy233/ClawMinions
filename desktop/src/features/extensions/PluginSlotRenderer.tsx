import { ScopedErrorBoundary } from '@claw-web/components/ErrorBoundary';
import React, { useState } from 'react';
import { Icon } from '@claw-web/components/Icons';
import { isValidHexAccent, readStoredCustomAccent, saveCustomAccent } from '@claw-web/lib/theme';
import type { PluginUiContribution } from '../../bridge/types';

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
export function PluginSlotRenderer(props: PluginSlotRendererProps) {
  return <ScopedErrorBoundary scope="插件槽位"><PluginSlotContent {...props} /></ScopedErrorBoundary>;
}
function PluginSlotContent({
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

  const cards = contributions.filter((item): item is Extract<PluginUiContribution, { kind: 'card' }> => item.kind === 'card');
  const actions = contributions.filter((item): item is Extract<PluginUiContribution, { kind: 'action' }> => item.kind === 'action');
  const themes = contributions.filter((item): item is Extract<PluginUiContribution, { kind: 'theme' }> => item.kind === 'theme');

  return (
    <div className="ext-slot-stack">
      {cards.length > 0 && (
        <div className="ext-slot-cards">
          {cards.map((item) => {
            const toneClass = item.tone && item.tone !== 'default' ? `is-${item.tone}` : '';
            return (
              <div key={`${item.pluginId}:${item.id}`} className={`ext-slot-card ${toneClass}`}>
                <div className="ext-slot-card-head">
                  <strong>{item.title}</strong>
                  {item.badge && <span className={`ext-pill ${toneClass}`}>{item.badge}</span>}
                </div>
                {item.description && <p className="ext-slot-desc">{item.description}</p>}
                {item.items && item.items.length > 0 && (
                  <dl className="ext-slot-kv-grid">
                    {item.items.map((kv, idx) => (
                      <div key={`${kv.label}-${idx}`} className="ext-slot-kv-cell">
                        <dt>{kv.label}</dt>
                        <dd title={kv.value}>{kv.value}</dd>
                      </div>
                    ))}
                  </dl>
                )}
              </div>
            );
          })}
        </div>
      )}

      {actions.length > 0 && (
        <div className="ext-slot-actions-bar" role="group" aria-label="快捷操作">
          {actions.map((item) => {
            const isConfirm = confirmingId === item.id;
            const isBusy = runningId === item.id;
            return (
              <div key={`${item.pluginId}:${item.id}`} className="ext-slot-action-group">
                <button
                  type="button"
                  className={`play-btn ext-slot-action-btn ${isConfirm ? 'is-confirm' : ''}`}
                  disabled={disabled || Boolean(runningId)}
                  title={item.description || `执行 /${item.command}${item.defaultArgs ? ` ${item.defaultArgs}` : ''}`}
                  onClick={() => void handleAction(item)}
                >
                  <Icon name="play" className="ico-xs" />
                  <span>{isBusy ? '执行中…' : isConfirm ? `确认${item.label}` : item.label}</span>
                  <code className="ext-action-cmd">/{item.command}</code>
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
            );
          })}
        </div>
      )}

      {themes.length > 0 && (
        <div className="ext-slot-themes-bar" role="group" aria-label="插件主题强调色">
          {themes.map((item) => {
            const validColor = isValidHexAccent(item.accent);
            const isApplied = validColor && activeAccent?.toLowerCase() === item.accent.trim().toLowerCase();
            return (
              <button
                key={`${item.pluginId}:${item.id}`}
                type="button"
                className={`ext-theme-pill ${isApplied ? 'active' : ''}`}
                disabled={!validColor}
                title={item.description || `点击应用主题强调色 ${item.accent}`}
                onClick={() => handleThemeApply(item)}
              >
                <i className="ext-swatch" style={{ background: validColor ? item.accent : 'var(--dim)' }} />
                <span>{item.label}</span>
                <code className="d">{item.accent}</code>
                {isApplied && <Icon name="check" className="ico-xs" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
