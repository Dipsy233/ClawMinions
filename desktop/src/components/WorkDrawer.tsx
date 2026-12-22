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
import { DesktopAttachmentCards } from './AttachmentCards';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { MarkdownText } from './MarkdownText';
import { CodeBlock } from './CodeBlock';
import { DiffViewer } from './DiffViewer';
import { FileChanges } from './FileChanges';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import {
  actorLabel,
  fmtCost,
  fmtRelTime,
  fmtTokens,
  memberStatusText,
  renderPhrase,
  uiTerm,
  type TouchedFileEntry,
} from '../lib/format';
import {
  buildRidgelineLandscapeSvg,
  DEMO_CREW,
  DEMO_FILES,
  DEMO_GOAL,
  getDemoPatch,
} from '../lib/demoData';
import { useUserPreferences } from '../lib/preferences';
import { isTauriRuntime, transport } from '../lib/transport';
import type { AppMode, DrawerTab, FileDiffPayload, WorkspaceFilePayload } from '../types/bridge';

export interface WorkDrawerProps {
  mode: AppMode;
  view: RunView;
  /** Changes whenever the mutable RunView receives an event. */
  revision?: number;
  tab: DrawerTab;
  touchedFiles: TouchedFileEntry[];
  activeSessionKey?: string;
  activeWorkspaceKey?: string;
  workspacePath?: string;
  selectedFilePath: string;
  fileDiff: FileDiffPayload | null;
  fileDiffLoading: boolean;
  diffMoreLoading?: boolean;
  onLoadMoreDiff?: () => void;
  previewFile: WorkspaceFilePayload | null;
  previewLoading: boolean;
  previewError?: string;
  onFindMessages: (path: string) => void;
  onSelectMemberRoom?: (memberId: string) => void;
  // Demo state
  demoStep: number;
  demoOption: number;
  demoOpted: number;
  demoAnswerText: string;
  demoFileIdx: number;
  demoOld: boolean;
  demoWide: boolean;
  demoDay: boolean;
  demoMenu: boolean;
  onSelectTab: (tab: DrawerTab) => void;
  onClose: () => void;
  onSelectLiveFile: (path: string) => void;
  onRefreshLiveDiff: () => void;
  onLoadPreviewFile: (path: string, refresh?: boolean) => void;
  onExportTrace: () => void;
  // Demo controls
  onSelectDemoFile: (idx: number) => void;
  onToggleDemoOld: (old: boolean) => void;
  onToggleDemoWide: (wide: boolean) => void;
  onToggleDemoDay: () => void;
  onToggleDemoMenu: () => void;
}

const LANDSCAPE_DARK = buildRidgelineLandscapeSvg(false);
const LANDSCAPE_LIGHT = buildRidgelineLandscapeSvg(true);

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

export function WorkDrawer(props: WorkDrawerProps) {
  const {
    mode,
    view,
    revision,
    tab,
    touchedFiles,
    activeSessionKey,
    activeWorkspaceKey,
    workspacePath,
    selectedFilePath,
    fileDiff,
    fileDiffLoading,
    diffMoreLoading,
    onLoadMoreDiff,
    previewFile,
    previewLoading,
    previewError,
    onFindMessages,
    onSelectMemberRoom,
    demoStep,
    demoOption,
    demoOpted,
    demoAnswerText,
    demoFileIdx,
    demoOld,
    demoWide,
    demoDay,
    demoMenu,
    onSelectTab,
    onClose,
    onSelectLiveFile,
    onRefreshLiveDiff,
    onLoadPreviewFile,
    onExportTrace,
    onSelectDemoFile,
    onToggleDemoOld,
    onToggleDemoWide,
    onToggleDemoDay,
    onToggleDemoMenu,
  } = props;

  const { preferences } = useUserPreferences();
  const en = preferences.language === 'en';
  const tauriAvailable = useMemo(() => isTauriRuntime(), []);

  const [source, setSource] = useState(false);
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
      } else if ((item.kind === 'msg' && item.to === 'user') || item.kind === 'deliver') {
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

  const previewableFiles = useMemo(
    () =>
      touchedFiles.filter((f) =>
        /\.(html?|svg|md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path),
      ),
    [touchedFiles],
  );

  const topologyRows = useMemo(() => {
    const roots = buildForest(view);
    return flattenTopologyForest(roots, collapsedNodes);
  }, [view, revision, collapsedNodes]);

  const renderDemoPreview = () => {
    const before = demoOld || demoStep < 2;
    const light = demoDay || before;
    const compact = !demoWide && !before && demoStep >= 3;
    const hide = compact && !demoOpted;
    const inside = compact && Boolean(demoOpted);

    return (
      <>
        <div className="tools">
          <button
            className={`pill-btn ${!demoWide ? 'on' : ''}`}
            onClick={() => onToggleDemoWide(false)}
            title="320px 窄屏"
          >
            <Icon name="phone" />
          </button>
          <button
            className={`pill-btn ${demoWide ? 'on' : ''}`}
            onClick={() => onToggleDemoWide(true)}
            title="自适应宽屏"
          >
            <Icon name="desktop" />
          </button>
          <span className="mono d" style={{ fontSize: 11.5, flex: 1 }}>
            {demoWide ? '自适应' : '320px'}
          </span>
          {demoStep >= 2 && (
            <>
              <button
                className={`pill-btn ${demoOld ? 'on' : ''}`}
                onClick={() => onToggleDemoOld(true)}
              >
                原版
              </button>
              <button
                className={`pill-btn ${!demoOld ? 'on' : ''}`}
                onClick={() => onToggleDemoOld(false)}
              >
                {demoStep === 3 ? `方案 ${demoOption ? 'B' : 'A'}` : '当前'}
              </button>
            </>
          )}
        </div>

        <div className="canvas">
          <div className={`surface ${demoWide ? 'wide' : ''}`}>
            <div className={`site ${light ? 'day' : ''}`}>
              <nav
                className={
                  demoStep === 3 && !before && !demoWide
                    ? 'test'
                    : demoStep === 2 && !before && !demoWide
                      ? 'broken'
                      : ''
                }
              >
                <svg className="mount" viewBox="0 0 40 28">
                  <path d="M0 26L16 1L20 8L9 26ZM13 26L26 5L40 26H31L26 18L21 26Z" />
                </svg>
                {!hide && (
                  <span className="wordmark">
                    Ridgeline <em>Trails</em>
                  </span>
                )}
                <span style={{ flex: 1 }} />
                {!before && !inside && (
                  <button onClick={onToggleDemoDay} title="切换主题">
                    <Icon name={light ? 'moon' : 'sun'} />
                  </button>
                )}
                <button onClick={onToggleDemoMenu} title="导航菜单">
                  <Icon name={demoMenu ? 'x' : 'menu'} />
                </button>
              </nav>

              {demoMenu && (
                <div className="menu">
                  <button onClick={onToggleDemoMenu}>路线概览</button>
                  <button onClick={onToggleDemoMenu}>海拔与里程</button>
                  {inside && (
                    <button onClick={onToggleDemoDay}>
                      <Icon name={light ? 'moon' : 'sun'} />
                      切换主题
                    </button>
                  )}
                </div>
              )}

              <div className="land">
                <div
                  style={{ position: 'absolute', inset: 0 }}
                  dangerouslySetInnerHTML={{ __html: light ? LANDSCAPE_LIGHT : LANDSCAPE_DARK }}
                />
                <div className="hero">
                  <span>TRAIL 07 / ALPINE</span>
                  <h1>Dusk Ridge</h1>
                  <div>暮色山径</div>
                </div>
              </div>

              <div className="facts">
                <div>
                  <label>全程距离</label>
                  <b>12.8</b> km
                </div>
                <div>
                  <label>累计爬升</label>
                  <b>860</b> m
                </div>
                <div>
                  <label>预计用时</label>
                  <b>5.5</b> h
                </div>
              </div>

              <div className="chart">
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5 }}>
                  <b>海拔变化</b>
                  <span className="d">1,460 – 2,320 m</span>
                </div>
                <svg viewBox="0 0 280 70" preserveAspectRatio="none">
                  <path
                    fill="none"
                    stroke="currentColor"
                    strokeWidth={1.8}
                    d="M0 63L13 58 17 59 34 47 46 48 57 37 66 40 79 29 87 31 94 24 107 29 116 21 122 24 147 6 156 14 161 13 172 21 180 17 194 31 205 30 218 43 224 43 233 39 248 51 259 48 271 58 280 62"
                  />
                </svg>
                <p>沿松林小径向西攀升，穿过山口后抵达开阔山脊。</p>
              </div>
            </div>
          </div>
        </div>

        <div className="caption">
          {before ? (
            '原版 · 仅亮色'
          ) : demoStep === 2 && !demoWide ? (
            <span className="r">菜单按钮超出右边界 12px</span>
          ) : demoStep === 3 && !demoWide ? (
            <span>方案 {demoOption ? 'B：开关进菜单' : 'A：隐藏品牌名'}</span>
          ) : (
            <span>当前实现 · {DEMO_FILES[1]!.name}</span>
          )}
        </div>
      </>
    );
  };

  const normalizePreviewUrl = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (/^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])(:\d+)?(\/|$)/i.test(trimmed)) {
      return `http://${trimmed}`;
    }
    return '';
  };

  const renderLivePreview = () => {
    const isHtml = previewFile?.mime === 'text/html';
    const isSvg = previewFile?.mime === 'image/svg+xml';
    const isMarkdown = previewFile?.mime === 'text/markdown';

    const submitUrl = () => {
      const normalized = normalizePreviewUrl(liveUrl);
      if (normalized) {
        setLiveUrl(normalized);
        setActiveIframeUrl(normalized);
      }
    };

    return (
      <>
        <div className="tools">
          <button
            className={`pill-btn ${!liveWide ? 'on' : ''}`}
            onClick={() => setLiveWide(false)}
            title="320px 窄屏"
          >
            <Icon name="phone" />
          </button>
          <button
            className={`pill-btn ${liveWide ? 'on' : ''}`}
            onClick={() => setLiveWide(true)}
            title="自适应宽屏"
          >
            <Icon name="desktop" />
          </button>
          <input
            className="preview-url-input"
            value={liveUrl}
            onChange={(e) => setLiveUrl(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') submitUrl();
            }}
            placeholder="localhost:3000（预览本地服务）"
          />
          <button className="pill-btn on" onClick={submitUrl} disabled={!normalizePreviewUrl(liveUrl)}>
            加载
          </button>
          {activeIframeUrl && (
            <button className="pill-btn" onClick={() => setActiveIframeUrl('')}>
              清除
            </button>
          )}
        </div>

        {previewableFiles.length > 0 && !activeIframeUrl && (
          <div className="tools" style={{ paddingTop: 6, paddingBottom: 6 }}>
            {previewableFiles.slice(0, 8).map((f) => (
              <button
                key={f.path}
                className={`pill-btn mono ${previewFile?.path === f.path ? 'on' : ''}`}
                onClick={() => onLoadPreviewFile(f.path)}
              >
                {f.name}
              </button>
            ))}
          </div>
        )}

        {!activeIframeUrl && previewFile && (
          <div className="tools">
            <button className="pill-btn" onClick={() => onLoadPreviewFile(previewFile.path, true)}>
              刷新文件
            </button>
            <button
              className={`pill-btn ${source ? 'on' : ''}`}
              aria-pressed={source}
              onClick={() => setSource((v) => !v)}
            >
              {source ? '查看预览' : '查看源码'}
            </button>
            <button className="pill-btn" onClick={() => void handleCopyPath(previewFile.path)}>
              {copyStatus}
            </button>
            {tauriAvailable && (
              <button
                className="pill-btn"
                onClick={() => void handleOpenExternalFile(previewFile.path)}
                data-tip="使用系统默认程序或编辑器打开文件"
              >
                <Icon name="external" />
                <span>外部打开</span>
              </button>
            )}
          </div>
        )}
        <div className="canvas">
          {activeIframeUrl ? (
            <div className={`surface ${liveWide ? 'wide' : ''}`}>
              <iframe
                src={activeIframeUrl}
                title="本地服务预览"
                sandbox="allow-scripts allow-same-origin allow-forms"
              />
            </div>
          ) : previewLoading ? (
            <div className="d mono">读取预览文件中…</div>
          ) : previewError ? (
            <div role="alert" className="r" style={{ padding: 16 }}>
              {previewError}
            </div>
          ) : previewFile ? (
            source ? (
              <div className="source-preview">
                <CodeBlock
                  key={previewFile.path}
                  text={previewFile.content}
                  language={previewFile.path.split('.').pop()}
                  numbered
                />
              </div>
            ) : isHtml || isSvg ? (
              <div className={`surface ${liveWide ? 'wide' : ''}`}>
                <iframe srcDoc={previewFile.content} title={previewFile.path} sandbox="allow-scripts" />
              </div>
            ) : isMarkdown ? (
              <div className={`surface ${liveWide ? 'wide' : ''}`} style={{ padding: 16 }}>
                <div className="mono d" style={{ fontSize: 11.5, marginBottom: 10 }}>
                  {previewFile.path}
                </div>
                <MarkdownText text={previewFile.content} />
              </div>
            ) : (
              <div className={`surface ${liveWide ? 'wide' : ''}`} style={{ padding: 14 }}>
                <div className="mono d" style={{ fontSize: 11.5, marginBottom: 8 }}>
                  {previewFile.path} · {previewFile.size} bytes
                </div>
                <CodeBlock
                  key={previewFile.path}
                  text={previewFile.content}
                  language={previewFile.path.split('.').pop()}
                  numbered
                />
              </div>
            )
          ) : (
            <div className="d mono" style={{ textAlign: 'center', fontSize: 12, padding: 24 }}>
              输入本地开发服务地址（如 localhost:3000），或点击上方工作区改动文件进行实时预览。
            </div>
          )}
        </div>

        <div className="caption">
          <span>
            {activeIframeUrl
              ? `实时地址 · ${activeIframeUrl}`
              : previewFile
                ? `${previewFile.path} (${previewFile.mime})`
                : liveWide
                  ? '自适应画布'
                  : '320px 窄屏画布'}
          </span>
        </div>
      </>
    );
  };

  const renderDiff = () => {
    if (mode === 'demo') {
      const f = DEMO_FILES[demoFileIdx] ?? DEMO_FILES[0]!;
      const owner = DEMO_CREW[f.owner]!;
      const lines = getDemoPatch(demoFileIdx, demoStep, demoOpted);
      const demoPath = f.dir + f.name;
      return (
        <div className="scroll sheet">
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 }}>
            {DEMO_FILES.map((x, i) => (
              <button
                key={x.name}
                className={`pill-btn mono ${demoFileIdx === i ? 'on' : ''}`}
                onClick={() => onSelectDemoFile(i)}
              >
                {x.name}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Avatar face={owner.face} cls={owner.cls} sm />
            <b style={{ color: owner.color }}>{owner.name}</b>
            <span className="mono d">{demoPath}</span>
            <button className="pill-btn" onClick={() => void handleCopyPath(demoPath)}>
              <Icon name="copy" className="ico-xs" />
              <span>{copyStatus}</span>
            </button>
            <button className="pill-btn" onClick={() => onFindMessages(demoPath)}>
              <Icon name="search" className="ico-xs" />
              <span>定位关联消息</span>
            </button>
          </div>
          <DiffViewer key={`${demoPath}-${demoStep}-${demoOpted}`} path={demoPath} lines={lines} />
        </div>
      );
    }

    const activeEntry = touchedFiles.find((f) => f.path === selectedFilePath) ?? touchedFiles[0];
    const ownerMember = activeEntry?.ownerId ? view.members[activeEntry.ownerId] : undefined;
    const ownerVis = ownerMember
      ? resolveMemberVisual(view, ownerMember, ownerMember.id === rId)
      : null;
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

    return (
      <div className="scroll sheet">
        {runAttachments.length > 0 && (
          <div className="drawer-att-section">
            <div className="d mono" style={{ fontSize: 11.5, marginBottom: 6 }}>
              会话图片附件 ({runAttachments.length})
            </div>
            <DesktopAttachmentCards attachments={runAttachments} routing={attachmentRouting} />
          </div>
        )}
        {touchedFiles.length === 0 ? (
          <div className="d mono" style={{ fontSize: 12 }}>
            当前工作区尚无文件变更记录。
          </div>
        ) : (
          <>
            <FileChanges
              view={view}
              files={touchedFiles}
              selected={activeEntry?.path ?? ''}
              onSelect={onSelectLiveFile}
            />
            {activeEntry && (
              <div
                className="diff-file-toolbar"
                style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 8 }}
              >
                {ownerVis && ownerMember && (
                  <>
                    <Avatar face={ownerVis.face} cls={ownerVis.cls} sm />
                    <b style={{ color: ownerVis.color }}>{actorLabel(view, ownerMember.id)} · 操作记录</b>
                  </>
                )}
                <span className="mono d" style={{ overflowWrap: 'anywhere' }}>
                  {activeEntry.path}
                </span>
                <button
                  type="button"
                  className="pill-btn"
                  data-tip="复制文件相对路径"
                  onClick={() => void handleCopyPath(activeEntry.path)}
                >
                  <Icon name="copy" className="ico-xs" />
                  <span>{copyStatus}</span>
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  data-tip="在群聊中检索涉及该文件的消息与工具记录"
                  onClick={() => onFindMessages(activeEntry.path)}
                >
                  <Icon name="search" className="ico-xs" />
                  <span>定位关联消息</span>
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  data-tip="在预览画布中打开该文件"
                  onClick={() => {
                    onLoadPreviewFile(activeEntry.path);
                    onSelectTab('preview');
                  }}
                >
                  <Icon name="eye" className="ico-xs" />
                  <span>预览文件</span>
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  disabled={!tauriAvailable}
                  data-tip={
                    tauriAvailable
                      ? '在系统外部编辑器或文件关联程序中打开'
                      : '仅在桌面端 Tauri 运行时支持外部打开'
                  }
                  onClick={() => void handleOpenExternalFile(activeEntry.path)}
                >
                  <Icon name="external" className="ico-xs" />
                  <span>外部打开</span>
                </button>
                <button
                  type="button"
                  className="pill-btn"
                  style={{ marginLeft: 'auto' }}
                  onClick={onRefreshLiveDiff}
                  data-tip="重新拉取 Git 变更差异"
                  title="重新拉取 Git 变更差异"
                >
                  <Icon name="refresh" />
                  <span>刷新</span>
                </button>
              </div>
            )}
            {openExtError && (
              <p className="r mono" style={{ fontSize: 11.5, margin: '4px 0 8px' }}>
                外部打开失败：{openExtError}
              </p>
            )}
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
                {fileDiff?.truncated && onLoadMoreDiff && <button className="pill-btn" disabled={diffMoreLoading} onClick={onLoadMoreDiff}>
                  {diffMoreLoading ? '正在加载…' : '加载剩余 Hunk（下一批）'}
                </button>}
              </>
            )}
          </>
        )}
      </div>
    );
  };

  const renderDemoTopology = () => {
    const rootRole = uiTerm('root');
    return (
      <div className="topology-tree" style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <span style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--mute)' }}>
            自治团队拓扑与等待链
          </span>
          <span className="d mono" style={{ fontSize: 11 }}>
            {demoStep >= 1 ? '4 成员 · 1 统筹 + 3 专职' : '1 成员'}
          </span>
        </div>
        {DEMO_CREW.slice(0, demoStep >= 1 ? 4 : 1).map((m) => {
          const isRoot = m.root;
          const isSteppedBack = isRoot && (demoStep === 2 || demoStep === 4);
          const isWaitingPeer = !isRoot && m.id === 3 && demoStep === 1;
          const isAsking = isRoot && demoStep === 3;
          const displayName = isRoot ? rootRole : m.name;
          return (
            <div
              key={m.id}
              className={`topo-node ${isWaitingPeer || isAsking ? 'is-waiting' : ''}`}
              style={{
                marginLeft: isRoot ? 0 : 18,
                padding: '9px 11px',
                borderRadius: 8,
                border: '1px solid var(--line2)',
                background: 'var(--elev)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                {!isRoot && <span className="topo-indent mono d" style={{ fontSize: 11.5 }}>└─</span>}
                <Avatar face={m.face} cls={m.cls} sm />
                <strong style={{ fontSize: 12.5 }}>{displayName}</strong>
                {!isRoot && (
                  <span className="tagv mono" title="父节点 / 拉起者">
                    spawned by {rootRole}
                  </span>
                )}
                {isSteppedBack && (
                  <span className="tagv y mono" data-tip="stepBack: true · 让出槽位在 0 Token 下休眠统筹">
                    0 tok 休眠统筹
                  </span>
                )}
                {isRoot && (
                  <span className="tagv g mono" data-tip='持有 "user" 直连联系权与可转授能力 ⇢'>
                    ✉ &quot;user&quot; · spawn_team⇢
                  </span>
                )}
                <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11.5 }}>
                  {m.model}
                </span>
              </div>
              {isWaitingPeer && (
                <div className="topo-wait-pill mono" style={{ fontSize: 11.5, color: 'var(--p)' }}>
                  ⏳ 等待 theme ← nav [all]
                </div>
              )}
              {isAsking && (
                <div className="topo-wait-pill mono" style={{ fontSize: 11.5, color: 'var(--y)' }}>
                  ⏳ 等待 {uiTerm('you')} 澄清回复
                </div>
              )}
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center' }}>
                <span
                  className="topo-scope-chip tagv mono"
                  style={{
                    color: m.paths.startsWith('!') ? 'var(--o)' : 'var(--g)',
                    borderColor: m.paths.startsWith('!')
                      ? 'color-mix(in srgb, var(--o) 40%, var(--line2))'
                      : 'color-mix(in srgb, var(--g) 40%, var(--line2))',
                  }}
                >
                  {m.paths.startsWith('!') ? `⚠ ${m.paths}` : `✎ ${m.paths}`}
                </span>
                <span className="d" style={{ fontSize: 11.5 }}>{m.role}</span>
              </div>
            </div>
          );
        })}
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
          const directUserContact = m.contacts.includes('user') || flags.canDeliver || flags.canAskUser;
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
          const statusLabel = memberStatusText(view, m);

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
                borderRadius: 8,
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
                        ? `父节点 ${actorLabel(view, m.parentId)} · 由 ${actorLabel(view, m.spawnedBy)} 拉起`
                        : `由 ${spawnerLabel} spawn 拉起`
                    }
                  >
                    ↖ {spawnerLabel}
                  </span>
                )}

                {m.stepBack && (
                  <span
                    className="tagv y mono"
                    data-tip="stepBack: true · 已让出并发槽位，在 0 Token 下休眠统筹等待子团队唤醒"
                  >
                    0 tok 休眠统筹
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
                  data-tip={statusLabel}
                >
                  {m.status}
                  {m.pendingMail > 0 ? ` · ✉${m.pendingMail}` : ''}
                </span>

                <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11.5 }}>
                  {m.model || '—'} · <b>{fmtTokens(tokDisplay)}</b>
                  {costDisplay ? ` (${costDisplay})` : ''}
                </span>
              </div>

              {/* Row 2: Live activity / status line */}
              <div className="d" style={{ fontSize: 11.5, lineHeight: 1.45 }}>
                {statusLabel}
              </div>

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
                    borderRadius: 6,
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
                    ⏳ 等待 {waitInfo.chain.map((tid) => actorLabel(view, tid)).join(' ← ')}{' '}
                    <span className="d">[{m.waitState?.mode ?? 'all'}]</span>
                  </span>
                  {hasCycle && (
                    <strong
                      className="topo-cycle-alert"
                      style={{
                        color: '#fff',
                        background: 'var(--r)',
                        padding: '1px 6px',
                        borderRadius: 4,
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
                    data-tip='持有 "user" 联系端点，可直接向用户发起澄清或交付结果'
                  >
                    ✉ &quot;user&quot; 直连
                  </span>
                )}

                {delegableCaps.length > 0 && (
                  <span
                    className="tagv mono b2"
                    data-tip={`可向下级转授 (delegable) 的能力：${delegableCaps.map((c) => `${c.name}⇢`).join(', ')}`}
                  >
                    {flags.delegableSpawn
                      ? `spawn_team⇢ (+${delegableCaps.length})`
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
        {mode === 'live' && (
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
        )}
      </div>
    );

    if (mode === 'demo') {
      const allNodes: Array<[number, number, string, string, string]> = [
        [0, -1, '你的需求', DEMO_GOAL, '00:00'],
        [1, 0, '任务分工', 'theme 做变量与开关，nav 修窄屏，check 验证。', '00:14'],
        [2, 2, '首次接入', '主题开关与菜单并排。', '01:02'],
        [3, 3, '窄屏检查', '320px 下菜单按钮溢出 12px。', '01:18'],
        [4, -1, '你的决定', demoAnswerText, '01:29'],
        [4, 2, '更新导航', demoOpted ? '将开关移入菜单。' : '窄屏隐藏品牌文字。', '01:43'],
        [5, 3, '验收完成', '三个宽度通过，12 项测试全绿。', '02:01'],
      ];
      const nodes = allNodes.filter(([s]) => s <= demoStep);

      return (
        <div className="scroll sheet">
          {subSwitch}
          {(traceSubView === 'all' || traceSubView === 'topology') && renderDemoTopology()}
          {(traceSubView === 'all' || traceSubView === 'timeline') && (
            <>
              <div style={{ marginBottom: 16 }}>
                <LedgerView
                  mode={mode}
                  view={view}
                  touchedFiles={touchedFiles}
                  demoStep={demoStep}
                  active={false}
                  onSelectMemberRoom={onSelectMemberRoom}
                />
              </div>
              <div style={{ fontWeight: 600, marginBottom: 14 }}>决策与变更追溯</div>
              {nodes.map(([_, w, title, text, t], idx) => (
                <div
                  className="trace"
                  key={idx}
                  style={{ '--tone': w === -1 ? 'var(--y)' : DEMO_CREW[w]!.color } as React.CSSProperties}
                >
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                    <b>{w === -1 ? uiTerm('you') : w === 0 ? uiTerm('root') : DEMO_CREW[w]!.name}</b>
                    <span className="mu">{title}</span>
                    <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11 }}>
                      {t}
                    </span>
                  </div>
                  <p>{text}</p>
                </div>
              ))}
            </>
          )}
        </div>
      );
    }

    return (
      <div className="scroll sheet">
        {subSwitch}

        {(traceSubView === 'all' || traceSubView === 'topology') && renderLiveTopology()}

        {(traceSubView === 'all' || traceSubView === 'timeline') && (
          <>
            <div style={{ marginBottom: 16 }}>
              <LedgerView
                mode={mode}
                view={view}
                touchedFiles={touchedFiles}
                demoStep={demoStep}
                active={view.status === 'running'}
                onSelectMemberRoom={onSelectMemberRoom}
              />
            </div>

            <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--mute)', marginBottom: 10 }}>
              {en ? 'Key Collaboration Milestones' : '关键协作里程碑'}
            </div>

            {liveTraceNodes.length === 0 ? (
              <div className="d mono" style={{ fontSize: 12 }}>
                尚无运行轨迹。提交目标后将按时间顺序记录关键决策与交付节点。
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
    <section id="work">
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
            onClick={() => onSelectTab(k)}
          >
            <Icon name={ic} />
            <span>{label}</span>
          </button>
        ))}
        <span style={{ flex: 1 }} />
        <button className="icon-btn" onClick={onClose} title="关闭产物面板">
          <Icon name="x" />
        </button>
      </div>

      {tab === 'preview' ? (mode === 'demo' ? renderDemoPreview() : renderLivePreview()) : null}
      {tab === 'diff' ? renderDiff() : null}
      {tab === 'trace' ? renderTrace() : null}
    </section>
  );
}
