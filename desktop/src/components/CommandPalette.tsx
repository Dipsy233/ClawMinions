import React, { useLayoutEffect, useRef, useState } from 'react';
import { DESKTOP_SLASH_COMMANDS } from '../lib/slashCommands';
import type { WorkspaceRunGroup } from '../types/bridge';
import { Dialog } from './Dialog';

const keys: Record<string, string> = { new: 'Ctrl+N', crew: 'Ctrl+B', files: 'Ctrl+J', preview: 'Ctrl+J', budget: 'Ctrl+,', sessions: 'Ctrl+Shift+F' };

export function CommandPalette({ sessions, groups, onClose, onCommand, onSelect }: {
  sessions: boolean;
  groups: WorkspaceRunGroup[];
  onClose: () => void;
  onCommand: (value: string) => void;
  onSelect: (workspace: string, id: string, sessionKey?: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const rows = sessions ? groups.flatMap(group => group.runs.map(run => ({
    title: run.goal || run.runId, detail: `${group.name} · ${run.runId}`, key: run.sessionKey || `${group.workspace}/${run.runId}`,
    run: () => onSelect(group.workspace, run.runId, run.sessionKey),
  }))) : DESKTOP_SLASH_COMMANDS.map(command => ({
    title: `/${command.name}`, detail: command.desc, key: command.name,
    run: () => onCommand(`/${command.name}`),
  }));
  const results = rows.filter(row => `${row.title} ${row.detail} ${row.key}`.toLowerCase().includes(needle));
  const active = Math.min(index, results.length - 1);
  useLayoutEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  function select(i: number) {
    if (!results[i]) return;
    onClose();
    results[i].run();
  }
  const title = sessions ? '搜索工作区会话' : '命令面板';
  return <Dialog title={title} onClose={onClose} className="command-palette">
    <div className="modal-head"><strong>{title}</strong><span className="grow" /><small>↑ ↓ 选择　Enter 打开　Esc 关闭</small></div>
    <input data-initial-focus value={query} aria-label={title} placeholder={sessions ? '按任务、工作区或运行 ID 查找' : '输入命令或描述…'}
      onChange={e => { setQuery(e.target.value); setIndex(0); }} onKeyDown={e => {
        if (e.nativeEvent.isComposing || !results.length) return;
        if (e.key === 'Enter') { e.preventDefault(); select(active); }
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
        }
      }} />
    <div className="scroll" ref={list}>
      {results.map((row, i) => <button type="button" key={row.key} className={i === active ? 'on' : ''} onClick={() => select(i)}>
        <strong>{row.title}</strong><span>{row.detail}</span>{!sessions && <kbd>{keys[row.key]}</kbd>}
      </button>)}
      {!results.length && <p>没有匹配的{sessions ? '会话' : '命令'}</p>}
    </div>
  </Dialog>;
}
