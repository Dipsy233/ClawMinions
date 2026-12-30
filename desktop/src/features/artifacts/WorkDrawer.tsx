import React, { useMemo, useState } from 'react';
import {
  buildForest,
  isMemberCostKnown,
  memberAuthorityFlags,
  rootId,
  subtreeCost,
  subtreeCostKnown,
  subtreeTokens,
  traceWaitChain,
  type AttachmentView,
  type Member,
  type RunView,
  type TreeNode,
} from '@claw-view';
import { DesktopAttachmentCards } from '../../ui/AttachmentCards';
import { Avatar } from '@claw-web/components/Avatar';
import { Icon, type IconName } from '@claw-web/components/Icons';
import { MarkdownText } from '@claw-web/components/MarkdownText';
import { CodeBlock } from '@claw-web/components/CodeBlock';
import { DiffViewer } from '../../ui/DiffViewer';
import { FileChanges, fileMemberIds } from './FileChanges';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '@claw-web/lib/avatars';
import {
  actorLabel,
  fmtCost,
  fmtRelTime,
  fmtTokens,
  memberActivity,
  renderPhrase,
  uiTerm,
  type TouchedFileEntry,
} from '@claw-web/lib/format';
import { useUserPreferences } from '@claw-web/lib/preferences';
import { isTauriRuntime, transport } from '../../bridge/transport';
import type { DrawerTab, FileDiffPayload, WorkspaceFilePayload } from '../../bridge/types';

export interface WorkDrawerProps {
  view: RunView;
  /** Changes whenever the mutable RunView receives an event. */
  revision?: number;
  tab: DrawerTab;
  reading: boolean;
  onToggleReading: () => void;
  touchedFiles: TouchedFileEntry[];
  activeSessionKey?: string;
  activeWorkspaceKey?: string;
  workspacePath?: string;
  selectedFilePath: string;
  fileDiff: FileDiffPayload | null;
  fileDiffLoading: boolean;
  diffMoreLoading?: boolean;
  onLoadMoreDiff?: () => void;
  previewableFiles: TouchedFileEntry[];
  previewFile: WorkspaceFilePayload | null;
  previewLoading: boolean;
  previewError?: string;
  onFindMessages: (path: string) => void;
  onSelectMemberRoom?: (memberId: string) => void;
  onSelectTab: (tab: DrawerTab) => void;
  onClose: () => void;
  onSelectLiveFile: (path: string) => void;
  onRefreshLiveDiff: () => void;
  onLoadPreviewFile: (path: string, refresh?: boolean) => void;
  onExportTrace: () => void;
}

type TraceSubView = 'all' | 'topology' | 'timeline';

interface FlatTopologyRow {
  node: TreeNode;
  depth: number;
  guide: string;
}

function flattenTopologyForest(roots: TreeNode[], collapsed: ReadonlySet<string>): FlatTopologyRow[] {
  const out: FlatTopologyRow[] = [];
  const walk = (node: TreeNode, depth: number, prefix: string, isLast: boolean) => {
    const guide = depth === 0 ? '' : `${prefix}${isLast ? '└─ ' : '├─ '}`;
    out.push({ node, depth, guide });
    if (collapsed.has(node.m.id)) return;
    const nextPrefix = depth === 0 ? '' : `${prefix}${isLast ? '   ' : '│  '}`;
    node.children.forEach((child, idx) => {
      walk(child, depth + 1, nextPrefix, idx === node.children.length - 1);
    });
  };
  roots.forEach((root, idx) => walk(root, 0, '', idx === roots.length - 1));
  return out;
}

function hasWriteCapability(m: Member): boolean {
  return m.capabilities.some(
    (c) =>
      !c.deferred &&
      (c.name === 'write' ||
        c.name === 'edit' ||
        c.name === 'shell' ||
        c.name === 'workspace.write' ||
        c.name === 'workspace.edit' ||
        c.name === 'workspace.shell'),
  );
}

function FileAction({ icon, label, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: IconName;
  label: string;
}) {
  return <button type="button" className="icon-btn" title={label} aria-label={label} {...props}>
    <Icon name={icon} />
  </button>;
}

export function WorkDrawer(props: WorkDrawerProps) {
  const {
    view,
    revision,
    tab,
    reading,
    onToggleReading,
    touchedFiles,
    activeSessionKey,
    activeWorkspaceKey,
    workspacePath,
    selectedFilePath,
    fileDiff,
    fileDiffLoading,
    diffMoreLoading,
    onLoadMoreDiff,
    previewableFiles,
    previewFile,
    previewLoading,
    previewError,
    onFindMessages,
    onSelectMemberRoom,
    onSelectTab,
    onClose,
    onSelectLiveFile,
    onRefreshLiveDiff,
    onLoadPreviewFile,
    onExportTrace,
  } = props;

  const { preferences } = useUserPreferences();
  const en = preferences.language === 'en';
  const tauriAvailable = useMemo(() => isTauriRuntime(), []);

  const [source, setSource] = useState(false);
  const [showUrl, setShowUrl] = useState(false);
  const [filesOpen, setFilesOpen] = useState(true);
  const [copyStatus, setCopyStatus] = useState('复制路径');
  const [openExtError, setOpenExtError] = useState('');
  const [liveWide, setLiveWide] = useState(true);
  const [liveUrl, setLiveUrl] = useState('');
  const [activeIframeUrl, setActiveIframeUrl] = useState('');
  const [traceSubView, setTraceSubView] = useState<TraceSubView>('all');
  const [collapsedNodes, setCollapsedNodes] = useState<Set<string>>(new Set());
  const [subtreeTokMode, setSubtreeTokMode] = useState(true);

  const rId = rootId(view);

  const handleOpenExternalFile = async (relPath: string) => {
    setOpenExtError('');
    if (!tauriAvailable) return;
    try {
      const target = workspacePath
        ? `${workspacePath.replace(/[\\/]+$/, '')}/${relPath.replace(/^[\\/]+/, '')}`
        : relPath;
      await transport.openPathExternal(target);
    } catch (err) {
      setOpenExtError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopyPath = async (pathText: string) => {
    try {
      await navigator.clipboard.writeText(pathText);
      setCopyStatus('已复制');
      window.setTimeout(() => setCopyStatus('复制路径'), 1600);
    } catch {
      setCopyStatus('复制失败');
    }
  };

  const liveTraceNodes = useMemo(() => {
    const out: Array<{ key: string; actorId?: string; isUser?: boolean; title: string; text: string; time: string }> = [];
    for (const item of view.items) {
      const time = fmtRelTime(item.at, view.startedAt);
      if (item.kind === 'user') {
        out.push({
          key: `tr_${item.seq}`,
          isUser: true,
          title: out.length === 0 ? '你的需求' : '你的回复 / 追单',
          text: item.text,
          time,
        });
      } else if (item.kind === 'sys') {
        const txt = item.text || renderPhrase(view, item.phrase);
        if (txt) {
          out.push({
            key: `tr_${item.seq}`,
            actorId: item.from ?? item.subjectId,
            title: '组织与里程碑',
            text: txt,
            time,
          });
        }
      } else if (item.kind === 'ask') {
        out.push({
          key: `tr_${item.seq}`,
          actorId: item.from,
          title: '发起澄清',
          text: item.text,
          time,
        });
      } else if (item.kind === 'msg' && item.to === 'user') {
        out.push({
          key: `tr_${item.seq}`,
          actorId: item.from,
          title: '发给你的消息',
          text: item.text || (item.attachments?.length ? '[图片]' : ''),
          time,
        });
      }
    }
    return out;
  }, [view, revision]);


  const topologyRows = useMemo(() => {
    const roots = buildForest(view);
    return flattenTopologyForest(roots, collapsedNodes);
  }, [view, revision, collapsedNodes]);

  const normalizePreviewUrl = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
      return `http://${trimmed}`;
    }
    return '';
  };

  const fileActions = (path: string) => (
    <>
      <FileAction label={copyStatus} icon={copyStatus === '已复制' ? 'check' : 'copy'} onClick={() => void handleCopyPath(path)} />
      {tauriAvailable && <FileAction label="外部打开" icon="external" onClick={() => void handleOpenExternalFile(path)} />}
    </>
  );

  const renderLivePreview = () => {
    const isPage = previewFile?.mime === 'text/html' || previewFile?.mime === 'image/svg+xml';
    const isMarkdown = previewFile?.mime === 'text/markdown';
    const canRender = isPage || isMarkdown;
    const canPick = Boolean(previewFile || previewableFiles.length || previewError || previewLoading);
    const urlMode = showUrl || !canPick;
    const normalized = normalizePreviewUrl(liveUrl);
    const switchSource = () => {
      setShowUrl(!urlMode);
      setActiveIframeUrl('');
      setOpenExtError('');
    };
    const submitUrl = () => {
      if (!normalized) return;
      setLiveUrl(normalized);
      setShowUrl(true);
      setActiveIframeUrl(normalized);
    };

    return (
      <>
        <div className="file-tools">
          {canPick && <button className="pill-btn" onClick={switchSource}>
            {urlMode ? '文件' : '网址'}
          </button>}
          {urlMode ? (
            <>
              <input className="preview-url-input" aria-label="预览地址" value={liveUrl}
                onChange={e => setLiveUrl(e.target.value)}
                onKeyDown={e => { if (!e.nativeEvent.isComposing && e.key === 'Enter') submitUrl(); }}
                placeholder="localhost:3000" />
              <button className="pill-btn" onClick={submitUrl} disabled={!normalized}>加载</button>
              {activeIframeUrl && <FileAction icon="x" label="清除地址" onClick={() => {
                setActiveIframeUrl(''); setLiveUrl(''); setShowUrl(false);
              }} />}
            </>
          ) : (
            <>
              <select className="file-select" aria-label="选择预览文件" title={previewFile?.path}
                value={previewFile?.path ?? ''} onChange={e => {
                  setOpenExtError('');
                  onLoadPreviewFile(e.target.value);
                }}>
                {!previewFile && <option value="" disabled>选择预览文件</option>}
                {previewFile && !previewableFiles.some(f => f.path === previewFile.path) && (
                  <option value={previewFile.path}>{previewFile.path}</option>
                )}
                {previewableFiles.map(f => <option key={f.path} value={f.path}>{f.path}</option>)}
              </select>
              {previewFile && <>
                {canRender && <FileAction icon={source ? 'eye' : 'code'} label={source ? '查看预览' : '查看源码'}
                  onClick={() => setSource(v => !v)} />}
                <FileAction icon="refresh" label="刷新文件" onClick={() => onLoadPreviewFile(previewFile.path, true)} />
                {fileActions(previewFile.path)}
              </>}
            </>
          )}
          {(urlMode || (canRender && !source)) && <FileAction icon={liveWide ? 'phone' : 'desktop'}
            label={liveWide ? '320px 窄屏' : '自适应宽屏'} onClick={() => setLiveWide(v => !v)} />}
        </div>
        {openExtError && <div role="alert" className="file-notice r">外部打开失败：{openExtError}</div>}
        <div className="canvas">
          {activeIframeUrl ? (
            <div className={`surface ${liveWide ? 'wide' : ''}`}>
              <iframe src={activeIframeUrl} title="本地服务预览" sandbox="allow-scripts allow-same-origin allow-forms" />
            </div>
          ) : urlMode ? (
            <div className="file-notice">输入本地服务地址，按 Enter 加载预览。</div>
          ) : previewLoading ? (
            <div role="status" className="file-notice">读取预览文件中…</div>
          ) : previewError ? (
            <div role="alert" className="file-notice r">{previewError}</div>
          ) : previewFile && (
            source || !canRender ? (
              <div className="source-preview">
                <CodeBlock key={previewFile.path} text={previewFile.content} language={previewFile.path.split('.').pop()} numbered />
              </div>
            ) : (
              <div key={previewFile.path} className={`surface ${liveWide ? 'wide' : ''}`}>
                {isPage ? <iframe srcDoc={previewFile.content} title={previewFile.path} sandbox="allow-scripts" /> : (
                  <div className="preview-article"><MarkdownText text={previewFile.content} /></div>
                )}
              </div>
            )
          )}
        </div>
      </>
    );
  };
  const renderDiff = () => {
    const activePath = selectedFilePath || touchedFiles[0]?.path;
    const activeEntry = touchedFiles.find((f) => f.path === activePath);
    const operators = activeEntry ? fileMemberIds(activeEntry) : [];
    const runAttachments = (() => {
      const seen = new Set<string>();
      const list: AttachmentView[] = [];
      for (const it of view.items) {
        if (!it.attachments) continue;
        for (const att of it.attachments) {
          if (!seen.has(att.uri)) {
            seen.add(att.uri);
            list.push(att);
          }
        }
      }
      return list;
    })();
    const attachmentRouting =
      activeSessionKey || activeWorkspaceKey
        ? {
            ...(activeSessionKey ? { sessionKey: activeSessionKey } : {}),
            ...(activeWorkspaceKey ? { workspaceKey: activeWorkspaceKey } : {}),
          }
        : undefined;

    const hasBrowser = touchedFiles.length > 0 || runAttachments.length > 0;
    return (
      <div className="sheet diff-layout">
        {hasBrowser && (
          <aside className="file-browser" id="file-browser" aria-label="文件与附件" hidden={!!activePath && !filesOpen}>
            {runAttachments.length > 0 && (
              <details className="file-attachments" open={!activePath}>
                <summary>会话图片附件 ({runAttachments.length})</summary>
                <DesktopAttachmentCards attachments={runAttachments} routing={attachmentRouting} />
              </details>
            )}
            {touchedFiles.length > 0 && activePath && <FileChanges view={view} files={touchedFiles}
              selected={activePath} onSelect={path => {
                setOpenExtError('');
                onSelectLiveFile(path);
              }} />}
          </aside>
        )}
        {!activePath ? (
          <div className="file-notice">当前工作区尚无文件变更记录。</div>
        ) : (
          <div className="diff-reader">
            <div className="file-tools diff-file-toolbar">
              {hasBrowser && <FileAction icon="rail" label={filesOpen ? '收起文件列表' : '展开文件列表'}
                aria-controls="file-browser" aria-expanded={filesOpen} onClick={() => setFilesOpen(open => !open)} />}
              <div className="diff-file-info">
                <div className="mono" title={activePath}><bdi>{activePath}</bdi></div>
                {operators.length > 0 && <div className="d">操作记录：{operators.map(id => actorLabel(view, id)).join('、')}</div>}
              </div>
              <FileAction label="预览文件" icon="eye" onClick={() => {
                setShowUrl(false);
                setActiveIframeUrl('');
                setOpenExtError('');
                setSource(false);
                onLoadPreviewFile(activePath);
              }} />
              <FileAction label="定位关联消息" icon="search" onClick={() => onFindMessages(activePath)} />
              {fileActions(activePath)}
              <FileAction label="刷新变更" icon="refresh" onClick={onRefreshLiveDiff} />
            </div>
            {openExtError && <div role="alert" className="file-notice r">外部打开失败：{openExtError}</div>}
            {fileDiffLoading ? (
              <div className="d mono" style={{ marginTop: 14 }}>
                正在加载变更差异…
              </div>
            ) : (
              <>
                {fileDiff?.isDiff && (
                  <div className="diff-stats">
                    <span className="g">
                      +
                      {fileDiff.additions ??
                        fileDiff.lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length}
                    </span>
                    <span className="r">
                      −
                      {fileDiff.deletions ??
                        fileDiff.lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length}
                    </span>
                    <small>{fileDiff.truncated ? `已加载 ${fileDiff.lines.length} / ${fileDiff.totalLines ?? '…'} 行` : '当前 Git 差异'}</small>
                  </div>
                )}
                {fileDiff && !fileDiff.isDiff && (
                  <p className="change-note">
                    当前文件内容预览（无可展示的 Git 文本差异）
                    {fileDiff.truncated ? ' · 内容已截断，请打开预览查看' : ''}
                  </p>
                )}
                <DiffViewer
                  key={fileDiff?.path ?? ''}
                  path={fileDiff?.path}
                  lines={fileDiff?.lines ?? ['(请选择文件查看差异)']}
                />
                {fileDiff?.truncated && fileDiff.nextOffset !== undefined && onLoadMoreDiff && <button className="pill-btn" disabled={diffMoreLoading} onClick={onLoadMoreDiff}>
                  {diffMoreLoading ? '正在加载…' : '加载剩余 Hunk（下一批）'}
                </button>}
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderLiveTopology = () => {
    if (topologyRows.length === 0) {
      return (
        <div className="topology-tree" style={{ marginBottom: 16 }}>
          <div className="d mono" style={{ fontSize: 12 }}>
            尚无活跃成员节点。任务启动后将实时展示自治团队树状拓扑、等待依赖链与写保护边界。
          </div>
        </div>
      );
    }

    return (
      <div className="topology-tree" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 18 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--mute)' }}>
            自治团队拓扑与等待链 ({view.order.length})
          </span>
          <button
            type="button"
            className={`pill-btn mono ${subtreeTokMode ? 'on' : ''}`}
            style={{ marginLeft: 'auto', fontSize: 11 }}
            onClick={() => setSubtreeTokMode((v) => !v)}
            data-tip="切换显示含子树的累计 Token 或仅成员自身 Token"
          >
            {subtreeTokMode ? '子树累计 Token' : '自身 Token'}
          </button>
        </div>

        {topologyRows.map(({ node, depth, guide }) => {
          const m = node.m;
          const isRoot = m.id === rId;
          const vis = resolveMemberVisual(view, m, isRoot);
          const waitInfo = m.waitState?.waitingFor.length ? traceWaitChain(view, m.id) : null;
          const hasCycle = Boolean(waitInfo?.hasCycle);
          const flags = memberAuthorityFlags(m);
          const directUserContact = m.contacts.includes('user');
          const delegableCaps = m.capabilities.filter((c) => !c.deferred && c.delegable);
          const activeCaps = m.capabilities.filter((c) => !c.deferred);
          const writable = m.writablePaths;
          const canWrite = hasWriteCapability(m);
          const isCollapsed = collapsedNodes.has(m.id);

          const tokDisplay = subtreeTokMode ? subtreeTokens(node) : m.usage.total;
          const costKnown = subtreeTokMode ? subtreeCostKnown(view, node) : isMemberCostKnown(view, m);
          const costVal = subtreeTokMode ? subtreeCost(node) : m.cost;
          const costDisplay = costKnown ? fmtCost(costVal, true) : '';

          const spawnerId = m.spawnedBy || m.parentId;
          const spawnerLabel = spawnerId ? actorLabel(view, spawnerId) : null;
          const activity = memberActivity(view, m);

          const nodeClasses = [
            'topo-node',
            m.status === 'running' ? 'is-running' : '',
            m.status === 'waiting' || waitInfo ? 'is-waiting' : '',
            hasCycle ? 'is-cycle' : '',
            m.status === 'retired' ? 'is-retired' : '',
          ]
            .filter(Boolean)
            .join(' ');

          return (
            <div
              key={m.id}
              className={nodeClasses}
              style={{
                marginLeft: Math.min(depth * 16, 64),
                padding: '9px 11px',
                borderRadius: 'var(--r-l)',
                border: hasCycle
                  ? '1px solid var(--r)'
                  : m.status === 'running'
                    ? '1px solid color-mix(in srgb, var(--g) 45%, var(--line2))'
                    : '1px solid var(--line2)',
                background: hasCycle
                  ? 'color-mix(in srgb, var(--r) 8%, var(--elev))'
                  : 'var(--elev)',
                opacity: m.status === 'retired' ? 0.68 : 1,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              {/* Row 1: Tree indent, fold toggle, avatar, name, spawner, status & tokens */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                {guide && (
                  <span className="topo-indent mono d" style={{ fontSize: 11.5, whiteSpace: 'pre' }}>
                    {guide}
                  </span>
                )}
                {node.children.length > 0 && (
                  <button
                    type="button"
                    className="pill-btn mono"
                    style={{ padding: '0 5px', fontSize: 11 }}
                    onClick={() =>
                      setCollapsedNodes((prev) => {
                        const next = new Set(prev);
                        if (next.has(m.id)) next.delete(m.id);
                        else next.add(m.id);
                        return next;
                      })
                    }
                    title={isCollapsed ? '展开子团队' : '折叠子团队'}
                  >
                    {isCollapsed ? `▸ +${node.children.length}` : '▾'}
                  </button>
                )}
                <Avatar face={vis.face} cls={vis.cls} sm dim={vis.dimmed} />
                {onSelectMemberRoom ? (
                  <button
                    type="button"
                    style={{ fontWeight: 650, fontSize: 12.5, color: vis.color }}
                    onClick={() => onSelectMemberRoom(m.id)}
                    data-tip={`点击直达 ${actorLabel(view, m.id)} 对话`}
                  >
                    {actorLabel(view, m.id)}
                  </button>
                ) : (
                  <strong style={{ fontSize: 12.5, color: vis.color }}>{actorLabel(view, m.id)}</strong>
                )}
                {isRoot && m.name && m.name !== actorLabel(view, m.id) && (
                  <span className="d mono" style={{ fontSize: 11 }}>({m.name})</span>
                )}
                {spawnerLabel && (
                  <span
                    className="tagv mono"
                    data-tip={
                      m.spawnedBy && m.parentId && m.spawnedBy !== m.parentId
                        ? `父节点 ${actorLabel(view, m.parentId)} · 由 ${actorLabel(view, m.spawnedBy)} 招募`
                        : `由 ${spawnerLabel} 招募`
                    }
                  >
                    ↖ {spawnerLabel}
                  </span>
                )}

                <span
                  className={`tagv mono ${
                    m.status === 'running'
                      ? 'g'
                      : m.status === 'failed'
                        ? 'r'
                        : m.status === 'retry'
                          ? 'o'
                          : m.status === 'waiting'
                            ? 'y'
                            : ''
                  }`}
                  data-tip={activity.text}
                >
                  {activity.badge}
                </span>

                <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11.5 }}>
                  {m.model || '—'} · <b>{fmtTokens(tokDisplay)}</b>
                  {costDisplay ? ` (${costDisplay})` : ''}
                </span>
              </div>

              {(activity.pending || (activity.detail && !waitInfo)) && (
                <div className="d" style={{ fontSize: 11.5, lineHeight: 1.45 }}>
                  {[!waitInfo && activity.detail, activity.pending].filter(Boolean).join(' · ')}
                </div>
              )}

              {/* Row 3: Real-time wait dependency chain & cycle detection */}
              {waitInfo && waitInfo.chain.length > 0 && (
                <div
                  className="topo-wait-pill mono"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 6,
                    padding: '4px 8px',
                    borderRadius: 'var(--r-s)',
                    fontSize: 11.5,
                    background: hasCycle
                      ? 'color-mix(in srgb, var(--r) 16%, var(--paper))'
                      : 'color-mix(in srgb, var(--p) 12%, var(--paper))',
                    border: hasCycle
                      ? '1px solid var(--r)'
                      : '1px solid color-mix(in srgb, var(--p) 35%, var(--line2))',
                    color: hasCycle ? 'var(--r)' : 'var(--fg)',
                  }}
                >
                  <span>
                    {m.waitState?.mode === 'any' ? '等待任一' : '等待全部'}：
                    {m.waitState?.waitingFor.map((id) => actorLabel(view, id)).join('、')}
                    {m.waitState?.mode === 'all' && m.waitState.waitTargets.length > 1 && (
                      <span className="d"> ({m.waitState.waitReported.length}/{m.waitState.waitTargets.length})</span>
                    )}
                  </span>
                  {hasCycle && (
                    <strong
                      className="topo-cycle-alert"
                      style={{
                        color: '#fff',
                        background: 'var(--r)',
                        padding: '1px 6px',
                        borderRadius: 'var(--r-s)',
                        fontSize: 11,
                      }}
                    >
                      ! 循环等待告警
                    </strong>
                  )}
                </div>
              )}

              {/* Row 4: writablePaths boundaries + boundary denials / CAS conflicts + user contact & delegable ⇢ */}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                {writable.length > 0 ? (
                  writable.map((p) => {
                    const isExclude = p.startsWith('!');
                    return (
                      <span
                        key={p}
                        className={`topo-scope-chip tagv mono ${isExclude ? 'is-exclude' : 'is-writable'}`}
                        data-tip={isExclude ? `写保护排除目录：禁止写入 ${p.slice(1)}` : `授权可写路径边界：${p}`}
                        style={{
                          color: isExclude ? 'var(--o)' : 'var(--g)',
                          borderColor: isExclude
                            ? 'color-mix(in srgb, var(--o) 42%, var(--line2))'
                            : 'color-mix(in srgb, var(--g) 42%, var(--line2))',
                          background: isExclude
                            ? 'color-mix(in srgb, var(--o) 10%, transparent)'
                            : 'color-mix(in srgb, var(--g) 10%, transparent)',
                        }}
                      >
                        {isExclude ? `! ${p}` : `✎ ${p}`}
                      </span>
                    );
                  })
                ) : canWrite ? (
                  <span className="topo-scope-chip tagv mono" style={{ color: 'var(--g)' }} data-tip="未限制子目录，共享工作区可写">
                    ✎ 全工作区可写
                  </span>
                ) : (
                  <span className="topo-scope-chip tagv mono d" data-tip="无写文件与命令执行工具，只读成员">
                    只读边界
                  </span>
                )}

                {m.denials > 0 && (
                  <span
                    className="tagv mono r"
                    style={{ borderColor: 'var(--r)' }}
                    data-tip="越界写入或未授权工具调用被 CapabilityRegistry / 写边界拦截次数"
                  >
                    拦截 ×{m.denials}
                  </span>
                )}
                {m.conflicts > 0 && (
                  <span
                    className="tagv mono o"
                    style={{ borderColor: 'var(--o)' }}
                    data-tip="WorkspaceTracker CAS 并发写冲突重试次数"
                  >
                    CAS 冲突 ×{m.conflicts}
                  </span>
                )}

                {directUserContact && (
                  <span
                    className="tagv mono y"
                    data-tip='持有 "user" 联系端点，可直接向你发消息'
                  >
                    ✉ &quot;user&quot; 直连
                  </span>
                )}

                {flags.canDelegate && !flags.delegableSpawn && (
                  <span className="tagv mono b2" data-tip="可招募成员，不可转授招人权">hire</span>
                )}

                {delegableCaps.length > 0 && (
                  <span
                    className="tagv mono b2"
                    data-tip={`可向下级转授 (delegable) 的能力：${delegableCaps.map((c) => `${c.name}⇢`).join(', ')}`}
                  >
                    {flags.delegableSpawn
                      ? `hire⇢${delegableCaps.length > 1 ? ` (+${delegableCaps.length - 1})` : ''}`
                      : `${delegableCaps
                          .slice(0, 2)
                          .map((c) => `${c.name}⇢`)
                          .join(' ')}${delegableCaps.length > 2 ? ` +${delegableCaps.length - 2}` : ''}`}
                  </span>
                )}

                {flags.deferredCount > 0 && (
                  <span
                    className="tagv mono d"
                    data-tip={`${flags.deferredCount} 项延迟激活 (deferred) 能力包，激活前 0 Schema Token`}
                  >
                    +{flags.deferredCount} 延迟包
                  </span>
                )}
                {activeCaps.length > 0 && delegableCaps.length === 0 && (
                  <span
                    className="tagv mono d"
                    data-tip={`已挂载能力：${activeCaps.map((c) => c.name).join(', ')}`}
                  >
                    {activeCaps.length} 能力
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>
    );
  };

  const renderTrace = () => {
    const subSwitch = (
      <div
        className="trace-subview-bar"
        style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 14, flexWrap: 'wrap' }}
      >
        <button
          type="button"
          className={`pill-btn ${traceSubView === 'all' ? 'on' : ''}`}
          onClick={() => setTraceSubView('all')}
        >
          全览分栏
        </button>
        <button
          type="button"
          className={`pill-btn ${traceSubView === 'topology' ? 'on' : ''}`}
          onClick={() => setTraceSubView('topology')}
        >
          团队拓扑与等待链
        </button>
        <button
          type="button"
          className={`pill-btn ${traceSubView === 'timeline' ? 'on' : ''}`}
          onClick={() => setTraceSubView('timeline')}
        >
          执行时间线与统计
        </button>
        <button
          type="button"
          className="pill-btn"
          style={{ marginLeft: 'auto' }}
          onClick={onExportTrace}
          data-tip="导出离线 HTML 甘特轨迹报告"
          title="导出离线 HTML 甘特轨迹报告"
        >
          <Icon name="external" />
          <span>导出 HTML 报告</span>
        </button>
      </div>
    );

    return (
      <div className="scroll sheet">
        {subSwitch}

        {(traceSubView === 'all' || traceSubView === 'topology') && renderLiveTopology()}

        {(traceSubView === 'all' || traceSubView === 'timeline') && (
          <>
            <div style={{ marginBottom: 16 }}>
              <LedgerView
                view={view}
                touchedFiles={touchedFiles}
                active={view.status === 'running'}
                onSelectMemberRoom={onSelectMemberRoom}
              />
            </div>

            <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--mute)', marginBottom: 10 }}>
              {en ? 'Key Collaboration Milestones' : '关键协作里程碑'}
            </div>

            {liveTraceNodes.length === 0 ? (
              <div className="d mono" style={{ fontSize: 12 }}>
                暂无执行记录
              </div>
            ) : (
              liveTraceNodes.map((n) => {
                const member = n.actorId ? view.members[n.actorId] : undefined;
                const vis = member ? resolveMemberVisual(view, member, member.id === rId) : null;
                const tone = n.isUser ? 'var(--y)' : vis?.color ?? 'var(--mute)';
                return (
                  <div className="trace" key={n.key} style={{ '--tone': tone } as React.CSSProperties}>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <b>{n.isUser ? uiTerm('you') : actorLabel(view, n.actorId)}</b>
                      <span className="mu">{n.title}</span>
                      <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11 }}>
                        {n.time}
                      </span>
                    </div>
                    <p>{n.text}</p>
                  </div>
                );
              })
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <section id="work" aria-label="产物">
      <div className="bar">
        {(
          [
            ['preview', 'eye', '预览'],
            ['diff', 'code', '变更'],
            ['trace', 'branch', '追溯'],
          ] as const
        ).map(([k, ic, label]) => (
          <button
            key={k}
            className={`tab ${tab === k ? 'on' : ''}`}
            aria-pressed={tab === k}
            onClick={() => onSelectTab(k)}
          >
            <Icon name={ic} />
            <span>{label}</span>
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button type="button" className="icon-btn reading-toggle" onClick={onToggleReading}
          title={reading ? '还原侧栏 (Esc)' : '专注阅读'} aria-label={reading ? '还原侧栏' : '专注阅读'}>
          <svg className="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d={reading ? 'M3 9h6V3m6 0v6h6M3 15h6v6m6 0v-6h6' : 'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'} />
          </svg>
          <span>{reading ? '还原侧栏' : '专注阅读'}</span>
        </button>
        <FileAction icon="x" label="关闭产物面板" onClick={onClose} />
      </div>

      {tab === 'preview' ? renderLivePreview() : null}
      {tab === 'diff' ? renderDiff() : null}
      {tab === 'trace' ? renderTrace() : null}
    </section>
  );
}
