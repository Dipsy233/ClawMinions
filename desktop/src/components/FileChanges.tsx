import React, { useState } from 'react';
import type { RunView } from '@claw-view';
import { actorLabel, type TouchedFileEntry } from '../lib/format';
import { useUserPreferences } from '../lib/preferences';

export function fileMemberIds(file: TouchedFileEntry) {
  return file.ownerIds ?? (file.ownerId ? [file.ownerId] : []);
}

/** Git status and runtime touches are independent evidence; a touch doesn't prove authorship of every changed line. */
export function FileChanges({
  view,
  files,
  selected,
  onSelect,
}: {
  view: RunView;
  files: TouchedFileEntry[];
  selected: string;
  onSelect: (path: string) => void;
}) {
  useUserPreferences(); // Re-render dynamically when wordStyle ('plain' | 'ship') or language changes
  const [owner, setOwner] = useState('');
  const [query, setQuery] = useState('');
  const [directory, setDirectory] = useState('');
  const [scope, setScope] = useState('');
  const filtered = files.filter(
    (f) =>
      (!owner || (owner === '__workspace__' ? !fileMemberIds(f).length : fileMemberIds(f).includes(owner))) &&
      (!directory || (f.dir || './') === directory) &&
      (!scope || (scope === 'git' ? f.gitChanged !== false : f.currentInputTouched)) &&
      f.path.toLowerCase().includes(query.toLowerCase()),
  );
  const groups = new Map<string, TouchedFileEntry[]>();
  for (const file of filtered) {
    const dir = file.dir || './';
    groups.set(dir, [...(groups.get(dir) ?? []), file]);
  }
  const owners = [...new Set(files.flatMap(fileMemberIds))];
  const changed = files.filter((f) => f.gitChanged !== false);
  return (
    <div className="file-changes">
      <details className="file-options">
        <summary>
          {owner || query || directory || scope ? `已筛选 ${filtered.length} / ${files.length}` : `${files.length} 个文件`}
          <span> · Git 变更 {changed.length}</span>
          <b>筛选</b>
        </summary>
        <div className="file-filters">
          <input
            type="search"
            aria-label="筛选变更文件"
            placeholder="搜索文件路径"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <select aria-label="按成员筛选文件" value={owner} onChange={(e) => setOwner(e.target.value)}>
            <option value="">全部成员</option>
            <option value="__workspace__">未记录成员操作</option>
            {owners.map((id) => (
              <option key={id} value={id}>
                {actorLabel(view, id)}
              </option>
            ))}
          </select>
          <select aria-label="按目录筛选文件" value={directory} onChange={(e) => setDirectory(e.target.value)}>
            <option value="">全部目录</option>
            {[...new Set(files.map((f) => f.dir || './'))].sort().map((dir) => (
              <option key={dir} value={dir}>
                {dir || './'}
              </option>
            ))}
          </select>
          <select aria-label="按操作范围筛选文件" value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="">全部记录</option>
            <option value="git">当前 Git 变更</option>
            <option value="input">本次输入后操作</option>
          </select>
        </div>
        <div className="change-summary">
          新增 {changed.filter(f => f.op === 'A').length} · 修改 {changed.filter(f => f.op === 'M').length} · 删除 {changed.filter(f => f.op === 'D').length}
        </div>
        <p className="change-note">
          成员标签仅记录本会话成功操作，Git 差异也可能包含已有修改。本次输入仅统计保留的成功写入记录。
        </p>
      </details>
      <div className="file-tree">
        {[...groups].map(([dir, entries]) => (
          <details key={dir} open>
            <summary>{dir}</summary>
            {entries.map((f) => (
              <button
                key={f.path}
                className={f.path === selected ? 'on' : ''}
                title={f.path}
                aria-current={f.path === selected ? 'true' : undefined}
                onClick={() => onSelect(f.path)}
              >
                <span
                  className={`op ${
                    f.gitChanged === false ? 'd' : f.op === 'A' ? 'g' : f.op === 'D' ? 'r' : 'y'
                  }`}
                >
                  {f.gitChanged === false ? '·' : f.op}
                </span>
                <span>{f.name}</span>
                <small>
                  {fileMemberIds(f).length ? fileMemberIds(f).map((id) => actorLabel(view, id)).join('、') : '工作区'}
                  {f.gitChanged === false ? ' · 无 Git 变更' : ''}
                </small>
              </button>
            ))}
          </details>
        ))}
        {!filtered.length && <p>没有匹配的文件</p>}
      </div>
    </div>
  );
}
