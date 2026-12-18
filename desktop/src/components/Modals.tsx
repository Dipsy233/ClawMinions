import React, { useEffect, useState } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import { BudgetModalBody } from './modals/BudgetModalBody';
import { RunsModalBody } from './modals/RunsModalBody';
import { ResourcesModalBody } from './modals/ResourcesModalBody';
import { HelpModalBody } from './modals/HelpModalBody';
import type {
  LimitsConfig,
  ModalKind,
  PluginCommandInfo,
  RecentRunSummary,
  ResourceStatusSummary,
} from '../types/bridge';

export { BudgetModalBody } from './modals/BudgetModalBody';
export { RunsModalBody } from './modals/RunsModalBody';
export { ResourcesModalBody } from './modals/ResourcesModalBody';
export { HelpModalBody } from './modals/HelpModalBody';

export interface ModalsProps {
  open: ModalKind;
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  resources: ResourceStatusSummary | null;
  pluginCommands: PluginCommandInfo[];
  soundEnabled: boolean;
  onToggleSound: () => void;
  onClose: () => void;
  onResumeRun: (runIdOrDir: string, sessionKey?: string) => Promise<void>;
  onDeleteRun?: (runId: string, directory?: string, sessionKey?: string) => Promise<void>;
  onUpdateLimits: (patch: LimitsConfig, persist: boolean) => Promise<void>;
  onToggleResource: (kind: 'plugin' | 'mcp' | 'skill', id: string) => Promise<void>;
  onReloadResources: () => Promise<void>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
}

export function Modals({
  open,
  recentRuns,
  limits,
  resources,
  pluginCommands,
  soundEnabled,
  onToggleSound,
  onClose,
  onResumeRun,
  onDeleteRun,
  onUpdateLimits,
  onToggleResource,
  onReloadResources,
  onRunSlashCommand,
}: ModalsProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [budgetDirty, setBudgetDirty] = useState(false);
  const [discard, setDiscard] = useState(false);

  const requestClose = () => {
    if (busy) return;
    if (open === 'budget' && budgetDirty) setDiscard(true);
    else onClose();
  };

  useEffect(() => {
    setError('');
    setDiscard(false);
    setBudgetDirty(false);
  }, [open]);

  if (!open || open === 'models' || open === 'about' || open === 'compact' || open === 'preferences') return null;

  const title =
    open === 'runs'
      ? '历史运行 (/resume)'
      : open === 'budget'
        ? '运行与请求重试设置 (/budget)'
        : open === 'help'
          ? '斜杠命令清单 (/help)'
          : '扩展、MCP 与技能 (/plugins · /mcp · /skills)';

  return (
    <>
      <Dialog title={title} className={open === 'budget' ? 'settings-card' : ''} onClose={requestClose}>
        <div className="modal-head">
          <strong>{title}</strong>
          <span style={{ flex: 1 }} />
          {open === 'resources' && (
            <button
              className="icon-btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onReloadResources();
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Icon name="refresh" />
              <span>热重载</span>
            </button>
          )}
          <button className="icon-btn" aria-label="关闭" disabled={busy} onClick={requestClose}>
            <Icon name="x" />
          </button>
        </div>

        <div className="modal-body">
          {open === 'runs' && (
            <RunsModalBody
              recentRuns={recentRuns}
              busy={busy}
              setBusy={setBusy}
              onClose={onClose}
              onResumeRun={onResumeRun}
              onDeleteRun={onDeleteRun}
            />
          )}
          {open === 'budget' && (
            <BudgetModalBody
              limits={limits}
              soundEnabled={soundEnabled}
              busy={busy}
              setBusy={setBusy}
              setError={setError}
              onDirtyChange={setBudgetDirty}
              onToggleSound={onToggleSound}
              onUpdateLimits={onUpdateLimits}
              onSaved={onClose}
            />
          )}
          {open === 'help' && (
            <HelpModalBody
              pluginCommands={pluginCommands}
              onClose={onClose}
              onRunSlashCommand={onRunSlashCommand}
            />
          )}
          {open === 'resources' && (
            <ResourcesModalBody
              resources={resources}
              busy={busy}
              onToggleResource={onToggleResource}
            />
          )}
          {error && <div className="form-err" role="alert">{error}</div>}
        </div>
      </Dialog>
      {discard && (
        <Dialog nested title="放弃未保存的运行设置" onClose={() => setDiscard(false)}>
          <div className="modal-head"><strong>运行设置尚未保存</strong></div>
          <div className="modal-body">
            <p>关闭将放弃此次修改。你也可以继续编辑并保存设置。</p>
            <div className="discard-actions">
              <button className="play-btn" data-initial-focus onClick={() => setDiscard(false)}>继续编辑</button>
              <button className="play-btn" onClick={() => { setDiscard(false); onClose(); }}>放弃修改</button>
            </div>
          </div>
        </Dialog>
      )}
    </>
  );
}
