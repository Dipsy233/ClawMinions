import React, { useEffect, useState } from 'react';
import { Dialog } from './Dialog';
import { Icon } from './Icons';
import { BudgetModalBody } from './modals/BudgetModalBody';
import { RunsModalBody } from './modals/RunsModalBody';
import { HelpModalBody } from './modals/HelpModalBody';
import type {
  LimitsConfig,
  ModalKind,
  PluginCommandInfo,
  RecentRunSummary,
} from '../types/bridge';

export { BudgetModalBody } from './modals/BudgetModalBody';
export { RunsModalBody } from './modals/RunsModalBody';
export { HelpModalBody } from './modals/HelpModalBody';

export interface ModalsProps {
  open: ModalKind;
  recentRuns: RecentRunSummary[];
  limits: LimitsConfig;
  pluginCommands: PluginCommandInfo[];
  soundEnabled: boolean;
  onToggleSound: () => void;
  onClose: () => void;
  onResumeRun: (runIdOrDir: string, sessionKey?: string) => Promise<void>;
  onDeleteRun?: (runId: string, directory?: string, sessionKey?: string) => Promise<void>;
  onUpdateLimits: (patch: LimitsConfig, persist: boolean) => Promise<void>;
  onRunSlashCommand: (cmdLine: string) => Promise<void>;
}

export function Modals({
  open,
  recentRuns,
  limits,
  pluginCommands,
  soundEnabled,
  onToggleSound,
  onClose,
  onResumeRun,
  onDeleteRun,
  onUpdateLimits,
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

  if (!open || open === 'models' || open === 'about' || open === 'compact' || open === 'preferences' || open === 'resources') {
    return null;
  }

  const title =
    open === 'runs'
      ? '历史运行 (/resume)'
      : open === 'budget'
        ? '运行与请求重试设置 (/budget)'
        : '斜杠命令清单 (/help)';

  return (
    <>
      <Dialog title={title} className={open === 'budget' ? 'settings-card' : ''} onClose={requestClose}>
        <div className="modal-head">
          <strong>{title}</strong>
          <span style={{ flex: 1 }} />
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
