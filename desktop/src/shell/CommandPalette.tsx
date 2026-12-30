import React, { useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TouchedFileEntry } from '@claw-web/lib/format';
import { DESKTOP_SLASH_COMMANDS } from './slashCommands';
import { workspaceId, type WorkspaceRef } from '../features/sessions/workspaceIdentity';
import type { WorkspaceRunGroup } from '../bridge/types';
import { Dialog } from '../ui/Dialog';

const keys: Record<string, string> = {
  new: 'Ctrl+N',
  sessions: 'Ctrl+B',
  budget: 'Ctrl+,',
};

export type CommandPaletteCategory = 'commands' | 'members' | 'files' | 'sessions';

export interface CommandPaletteMemberItem {
  id: string;
  label: string;
  room: string;
  detail?: string;
}

export interface CommandPaletteProps {
  sessions: boolean;
  groups: WorkspaceRunGroup[];
  members?: CommandPaletteMemberItem[];
  files?: TouchedFileEntry[];
  onClose: () => void;
  onCommand: (value: string) => void;
  onLoadMore: (targets: WorkspaceRunGroup[]) => Promise<boolean>;
  onSelect: (workspace: WorkspaceRef, id: string, sessionKey?: string) => void;
  onSelectRoom?: (room: string) => void;
  onSearchChat: (query: string) => void;
  onSelectFile?: (path: string) => void;
}

interface PaletteRow {
  kind: CommandPaletteCategory;
  badge: string;
  title: string;
  detail: string;
  key: string;
  shortcut?: string;
  searchText: string;
  run: () => void;
}

export function CommandPalette({
  sessions,
  groups,
  members = [],
  files = [],
  onClose,
  onCommand,
  onSelect,
  onLoadMore,
  onSelectRoom,
  onSelectFile,
  onSearchChat,
}: CommandPaletteProps) {
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<CommandPaletteCategory>(() => (sessions ? 'sessions' : 'commands'));
  const [index, setIndex] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();

  const trimmed = query.trim();
  const hasSlashPrefix = trimmed.startsWith('/');
  const hasAtPrefix = trimmed.startsWith('@');
  const hasHashPrefix = trimmed.startsWith('#');

  const effectiveScope: CommandPaletteCategory | 'all' = hasSlashPrefix
    ? 'commands'
    : hasAtPrefix
      ? 'members'
      : hasHashPrefix
        ? 'files'
        : trimmed && tab === 'commands'
          ? 'all'
          : tab;

  const needle = (hasSlashPrefix || hasAtPrefix || hasHashPrefix ? trimmed.slice(1) : trimmed)
    .trim()
    .toLowerCase();

  const commandRows = useMemo<PaletteRow[]>(
    () =>
      DESKTOP_SLASH_COMMANDS.map((command) => ({
        kind: 'commands',
        badge: '/',
        title: `/${command.name}`,
        detail: command.desc,
        key: `cmd:${command.name}`,
        shortcut: keys[command.name],
        searchText: `/${command.name} ${(command.aliases ?? []).join(' ')} ${command.desc}`.toLowerCase(),
        run: () => onCommand(`/${command.name}`),
      })),
    [onCommand],
  );

  const memberRows = useMemo<PaletteRow[]>(
    () =>
      members.map((m) => ({
        kind: 'members',
        badge: '@',
        title: `@${m.label}`,
        detail: m.detail || `跳转至 ${m.label} 对话房间`,
        key: `room:${m.room}:${m.id}`,
        searchText: `@${m.label} ${m.id} ${m.room} ${m.detail ?? ''}`.toLowerCase(),
        run: () => {
          if (onSelectRoom) onSelectRoom(m.room);
          else if (m.room === 'team') onCommand('/group');
        },
      })),
    [members, onSelectRoom, onCommand],
  );

  const fileRows = useMemo<PaletteRow[]>(
    () =>
      files.map((f) => ({
        kind: 'files',
        badge: `#${f.op}`,
        title: f.path,
        detail: `${f.gitChanged === false ? '会话操作记录' : `Git ${f.op}`} · 打开变更 Diff`,
        key: `file:${f.path}`,
        searchText: `#${f.path} ${f.name} ${f.dir}`.toLowerCase(),
        run: () => {
          if (onSelectFile) onSelectFile(f.path);
          else onCommand('/files');
        },
      })),
    [files, onSelectFile, onCommand],
  );

  const sessionRows = useMemo<PaletteRow[]>(
    () =>
      groups.flatMap((group) =>
        group.runs.map((run) => ({
          kind: 'sessions',
          badge: '会话',
          title: run.goal || run.runId,
          detail: `${group.name} · ${run.runId}`,
          key: `run:${run.sessionKey || `${workspaceId(group)}/${run.runId}`}`,
          searchText: `${run.goal} ${group.name} ${run.runId} ${group.workspace}`.toLowerCase(),
          run: () => onSelect(group, run.runId, run.sessionKey),
        })),
      ),
    [groups, onSelect],
  );

  const candidateRows = useMemo(() => {
    switch (effectiveScope) {
      case 'commands':
        return commandRows;
      case 'members':
        return memberRows;
      case 'files':
        return fileRows;
      case 'sessions':
        return sessionRows;
      case 'all':
        return [...commandRows, ...memberRows, ...fileRows, ...sessionRows];
    }
  }, [effectiveScope, commandRows, memberRows, fileRows, sessionRows]);

  const results = useMemo(
    () => (needle ? candidateRows.filter((row) => row.searchText.includes(needle)) : candidateRows),
    [candidateRows, needle],
  );

  const failed = groups.filter((group) => group.historyError);
  const remaining = groups.filter((group) => group.hasMore || group.historyError);
  async function loadOlderSessions(targets: WorkspaceRunGroup[]) {
    input.current?.focus({ preventScroll: true });
    setLoading(true);
    try {
      await onLoadMore(targets);
    } finally {
      setLoading(false);
    }
  }

  const active = results.length > 0 ? Math.max(0, Math.min(index, results.length - 1)) : 0;

  useLayoutEffect(() => {
    list.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, effectiveScope, needle]);

  function select(i: number) {
    if (!results[i]) return;
    onClose();
    results[i].run();
  }

  const title = sessions ? '搜索工作区会话' : '命令面板';

  const activeTabHighlight: CommandPaletteCategory =
    hasSlashPrefix ? 'commands' : hasAtPrefix ? 'members' : hasHashPrefix ? 'files' : tab;

  const placeholder =
    activeTabHighlight === 'sessions'
      ? '按任务、工作区或运行 ID 查找…'
      : activeTabHighlight === 'members'
        ? '输入 @成员名称 过滤并跳转房间…'
        : activeTabHighlight === 'files'
          ? '输入 #文件路径 过滤并打开变更 Diff…'
          : '输入命令、@成员、#变更文件 或关键词检索…';

  const emptyMessage = (() => {
    if (activeTabHighlight === 'sessions') return '没有匹配的会话';
    if (activeTabHighlight === 'members') return '没有匹配的成员房间';
    if (activeTabHighlight === 'files') return '没有匹配的变更文件';
    return '没有匹配的命令';
  })();

  const handleSwitchTab = (nextTab: CommandPaletteCategory) => {
    input.current?.focus({ preventScroll: true });
    setTab(nextTab);
    setIndex(0);
    // Strip leading trigger prefix if user clicks a category pill manually
    if (hasSlashPrefix || hasAtPrefix || hasHashPrefix) {
      setQuery(trimmed.slice(1));
    }
  };

  return (
    <Dialog title={title} onClose={onClose} className="command-palette">
      <div className="modal-head">
        <strong>{title}</strong>
        <small role="status">{results.length} 项</small>
        <span className="grow" />
        <small>↑ ↓ 选择　Enter 打开　Esc 关闭</small>
      </div>

      <div className="cp-tabs" role="group" aria-label="搜索范围">
        {(
          [
            ['commands', '全部/命令 /', commandRows.length],
            ['members', '成员房间 @', memberRows.length],
            ['files', '变更文件 #', fileRows.length],
            ['sessions', '跨工作区会话', sessionRows.length],
          ] as const
        ).map(([cat, label, count]) => (
          <button
            key={cat}
            type="button"
            className="cp-tab pill-btn"
            aria-pressed={activeTabHighlight === cat}
            onClick={() => handleSwitchTab(cat)}
          >
            <span>{label}</span>
            {count > 0 && (
              <small className="mono d" style={{ fontSize: 10.5 }}>
                {count}
              </small>
            )}
          </button>
        ))}
        <button type="button" className="cp-tab pill-btn" title="在当前对话中搜索 (Ctrl+F)"
          onClick={() => { onClose(); onSearchChat(trimmed); }}>聊天记录</button>
      </div>

      <input
        data-initial-focus
        ref={input}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={results.length ? `${listId}-${active}` : undefined}
        value={query}
        aria-label={title}
        placeholder={placeholder}
        onChange={(e) => {
          setQuery(e.target.value);
          setIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229 || !results.length) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            select(active);
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setIndex((active + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length);
          }
        }}
      />

      <div className="scroll" id={listId} role="listbox" aria-label="搜索结果" ref={list}>
        {results.map((row, i) => (
          <button
            type="button"
            key={row.key}
            id={`${listId}-${i}`}
            role="option"
            aria-selected={i === active}
            tabIndex={-1}
            onMouseDown={e => e.preventDefault()}
            onClick={() => select(i)}
          >
            <strong>
              <span
                className={`cp-badge tagv mono ${
                  row.kind === 'members'
                    ? 'y'
                    : row.kind === 'files'
                      ? 'g'
                      : row.kind === 'sessions'
                        ? 'b2'
                        : ''
                }`}
              >
                {row.badge}
              </span>
              <span>{row.title}</span>
            </strong>
            <span>{row.detail}</span>
            {row.shortcut ? <kbd>{row.shortcut}</kbd> : null}
          </button>
        ))}
      </div>
      {!results.length && <p>{emptyMessage}</p>}
      {(effectiveScope === 'sessions' || effectiveScope === 'all') && remaining.length > 0 && (
        <div className="cp-tabs">
          {failed.length > 0 && <button type="button" className="pill-btn" disabled={loading} onClick={() => void loadOlderSessions(failed)}>
            会话加载失败，重试
          </button>}
          {remaining.length > failed.length && <button type="button" className="pill-btn" disabled={loading} onClick={() => void loadOlderSessions(remaining)}>
            {loading ? '加载中…' : '继续搜索更多会话'}
          </button>}
        </div>
      )}
    </Dialog>
  );
}
