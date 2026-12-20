import React from 'react';
import type { ConvItem } from '@claw-view';
import { Icon } from './Icons';
import { getCachedTestCommand } from '../lib/chatModel';
export const testCommand = getCachedTestCommand;

/** Links and exit codes are trace evidence; an exit code never implies test coverage. */
export function DeliveryEvidence({ files, checks, onOpenFile, variant = 'desktop' }: {
  files: string[]; checks: ConvItem[]; onOpenFile: (path: string) => void; variant?: 'desktop' | 'mobile';
}) {
  if (!files.length && !checks.length) return null;
  const previewChips = files.slice(0, variant === 'mobile' ? 5 : 4);
  const allChecksPassed = checks.length > 0 && checks.every(item => item.exitCode === 0);
  const failedChecks = checks.filter(item => item.exitCode !== 0 && item.exitCode !== undefined).length;
  if (variant === 'mobile') return <div className="mobile-delivery-evidence" aria-label="交付关联产物与验证证据">
    {previewChips.length > 0 && <div className="delivery-evidence-row">
      {previewChips.map(path => <button key={path} type="button" className="delivery-file-chip" onClick={() => onOpenFile(path)} title={path}>
        <Icon name="file" className="ico-xs" /><span>{path.split('/').pop() || path}</span>
      </button>)}
      {files.length > previewChips.length && <button type="button" className="delivery-file-chip is-more" onClick={() => onOpenFile('')}>+{files.length - previewChips.length} 个文件</button>}
    </div>}
    {checks.length > 0 && <div className="delivery-evidence-row">{checks.slice(-4).map(item => {
      const cmd = (testCommand(item) || item.toolTarget || 'test').replace(/\s+/g, ' ').trim();
      const shortCmd = cmd.length > 36 ? `${cmd.slice(0, 34)}…` : cmd;
      const passed = item.exitCode === 0;
      return <span key={item.seq} className={`delivery-check-pill ${passed ? 'is-pass' : 'is-fail'}`} title={`${cmd} (exit ${item.exitCode})`}>
        <Icon name={passed ? 'check' : 'x'} className="ico-xs" /><code>{shortCmd}</code><em>exit {item.exitCode}</em>
      </span>;
    })}</div>}
  </div>;
  return <aside className="delivery-evidence" aria-label="交付关联记录">
    <div className="delivery-quick-strip">
      {previewChips.map(path => <button key={path} type="button" className="delivery-chip" title={`查看文件变更：${path}`} onClick={() => onOpenFile(path)}>
        <span className="delivery-chip-dot" aria-hidden="true" /><span>{path.split('/').pop() || path}</span>
      </button>)}
      {files.length > previewChips.length && <span className="delivery-more-hint">+{files.length - previewChips.length} 个文件</span>}
      {checks.length > 0 && <span className={`delivery-check-pill ${allChecksPassed ? 'is-pass' : failedChecks > 0 ? 'is-fail' : ''}`}>
        {allChecksPassed ? `✓ ${checks.length} 项验证退出 0` : failedChecks > 0 ? `! ${failedChecks} 项验证非零退出` : `验证记录 · ${checks.length}`}
      </span>}
    </div>
    {files.length > 0 && <details className="delivery-files"><summary>本运行关联文件 · 成员累计 {files.length}</summary>
      <div>{files.map(path => <button key={path} type="button" title={`查看 ${path}`} onClick={() => onOpenFile(path)}>{path}</button>)}</div>
    </details>}
    {checks.length > 0 && <details className="delivery-checks"><summary>查看交付前的验证命令记录 · {checks.length} 条</summary>
      <small>以下仅展示已记录的命令与退出码，完整验证结论以命令输出为准。</small>
      {checks.map(item => <details key={item.seq}><summary><code>{testCommand(item)}</code><span>退出 {item.exitCode}</span></summary>
        <pre>{item.toolResult || '该记录未保存命令输出。'}</pre>
      </details>)}
    </details>}
  </aside>;
}
