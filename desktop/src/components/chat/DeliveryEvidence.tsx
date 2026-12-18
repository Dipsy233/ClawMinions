import React from 'react';
import type { ConvItem } from '@claw-view';

export function testCommand(item: ConvItem): string | undefined {
  if (item.kind !== 'act' || item.toolName?.replace(/^workspace\./, '') !== 'shell' || item.exitCode === undefined) return undefined;
  let command = item.toolTarget || item.text;
  if (item.toolArgs) {
    try {
      const args = JSON.parse(item.toolArgs) as { command?: unknown };
      if (typeof args.command === 'string') command = args.command;
    } catch { /* Older trace records retain the display target. */ }
  }
  return /\b(test|check|pytest|vitest|jest|playwright)\b/i.test(command) ? command : undefined;
}

/** Links and exit codes are trace evidence; an exit code never implies test coverage. */
export function DeliveryEvidence({ files, checks, onOpenFile }: {
  files: string[]; checks: ConvItem[]; onOpenFile: (path: string) => void;
}) {
  if (!files.length && !checks.length) return null;
  const previewChips = files.slice(0, 4);
  const allChecksPassed = checks.length > 0 && checks.every(item => item.exitCode === 0);
  const failedChecks = checks.filter(item => item.exitCode !== 0 && item.exitCode !== undefined).length;
  return <aside className="delivery-evidence" aria-label="交付关联记录">
    <div className="delivery-quick-strip">
      {previewChips.map(path => {
        const shortName = path.split('/').pop() || path;
        return (
          <button
            key={path}
            type="button"
            className="delivery-chip"
            title={`查看文件变更：${path}`}
            onClick={() => onOpenFile(path)}
          >
            <span className="delivery-chip-dot" aria-hidden="true" />
            <span>{shortName}</span>
          </button>
        );
      })}
      {files.length > previewChips.length && (
        <span className="delivery-more-hint">+{files.length - previewChips.length} 个文件</span>
      )}
      {checks.length > 0 && (
        <span className={`delivery-check-pill ${allChecksPassed ? 'is-pass' : failedChecks > 0 ? 'is-fail' : ''}`}>
          {allChecksPassed ? `✓ ${checks.length} 项验证退出 0` : failedChecks > 0 ? `! ${failedChecks} 项验证非零退出` : `验证记录 · ${checks.length}`}
        </span>
      )}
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
