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
  return <aside className="delivery-evidence" aria-label="交付关联记录">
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
