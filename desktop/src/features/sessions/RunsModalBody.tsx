import React, { useState } from 'react';
import { Icon } from '@claw-web/components/Icons';
import type { RecentRunSummary } from '../../bridge/types';

export interface RunsModalBodyProps {
  recentRuns: RecentRunSummary[];
  busy: boolean;
  setBusy: (v: boolean) => void;
  onClose: () => void;
  onResumeRun: (runIdOrDir: string, sessionKey?: string) => Promise<void>;
  onDeleteRun?: (runId: string, directory?: string, sessionKey?: string) => Promise<void>;
}

export function RunsModalBody({
  recentRuns,
  busy,
  setBusy,
  onClose,
  onResumeRun,
  onDeleteRun,
}: RunsModalBodyProps) {
  const [confirmRunId, setConfirmRunId] = useState<string | null>(null);

  if (recentRuns.length === 0) {
    return (
      <div className="d mono" style={{ fontSize: 'var(--text-xs)' }}>
        当前工作区尚无 .clawminions/runs 历史运行记录。
      </div>
    );
  }

  return (
    <>
      {recentRuns.map((r) => {
        const key = r.sessionKey || r.runId;
        const isConfirm = confirmRunId === key;
        return (
          <div key={key} className="modal-row" style={{ gap: 8 }}>
            <button
              type="button"
              className="grow"
              style={{ textAlign: 'left', display: 'flex', flexDirection: 'column', gap: 2 }}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onResumeRun(r.directory || r.runId, r.sessionKey);
                  onClose();
                } finally {
                  setBusy(false);
                }
              }}
            >
              <div style={{ fontSize: 'var(--text-sm)' }}>{r.goal || r.runId}</div>
              <div className="sub">
                {r.runId} · {r.status}
                {r.minions ? ` · ${r.minions} 成员` : ''}
                {r.totalTokens ? ` · ${r.totalTokens.toLocaleString()} tok` : ''}
              </div>
            </button>
            {onDeleteRun && (
              <button
                type="button"
                className={`ws-run-del inline ${isConfirm ? 'confirm' : ''}`}
                disabled={busy}
                onClick={async (e) => {
                  e.stopPropagation();
                  if (!isConfirm) {
                    setConfirmRunId(key);
                    return;
                  }
                  setConfirmRunId(null);
                  setBusy(true);
                  try {
                    await onDeleteRun(r.runId, r.directory, r.sessionKey);
                  } finally {
                    setBusy(false);
                  }
                }}
                title={isConfirm ? '再次点击确认删除' : '删除此会话'}
              >
                {isConfirm ? <span>确认删除</span> : <Icon name="trash" className="ico-xs" />}
              </button>
            )}
            <button
              type="button"
              className="b2 mono"
              style={{ fontSize: 'var(--text-xs)', flexShrink: 0 }}
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onResumeRun(r.directory || r.runId, r.sessionKey);
                  onClose();
                } finally {
                  setBusy(false);
                }
              }}
            >
              打开 →
            </button>
          </div>
        );
      })}
    </>
  );
}
