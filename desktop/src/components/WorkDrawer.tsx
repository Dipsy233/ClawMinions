import React, { useMemo, useState } from 'react';
import { type AttachmentView, type RunView, rootId } from '@claw-view';
import { DesktopAttachmentCards } from './AttachmentCards';
import { Avatar } from './Avatar';
import { Icon } from './Icons';
import { MarkdownText } from './MarkdownText';
import { CodeBlock } from './CodeBlock';
import { FileChanges } from './FileChanges';
import { LedgerView } from './LedgerView';
import { resolveMemberVisual } from '../lib/avatars';
import { actorLabel, fmtRelTime, renderPhrase, type TouchedFileEntry } from '../lib/format';
import {
  buildRidgelineLandscapeSvg,
  DEMO_CREW,
  DEMO_FILES,
  DEMO_GOAL,
  getDemoPatch,
} from '../lib/demoData';
import type { AppMode, DrawerTab, FileDiffPayload, WorkspaceFilePayload } from '../types/bridge';

export interface WorkDrawerProps {
  mode: AppMode;
  view: RunView;
  tab: DrawerTab;
  touchedFiles: TouchedFileEntry[];
  activeSessionKey?: string;
  activeWorkspaceKey?: string;
  selectedFilePath: string;
  fileDiff: FileDiffPayload | null;
  fileDiffLoading: boolean;
  previewFile: WorkspaceFilePayload | null;
  previewLoading: boolean;
  previewError?: string;
  onFindMessages: (path: string) => void;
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

function DiffPatch({ lines }: { lines: string[] }) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const chunks: React.ReactNode[] = [];
  for (let i = 0; i < lines.length;) {
    const start = i;
    if (lines[i]?.startsWith(' ')) {
      while (i < lines.length && lines[i]?.startsWith(' ')) i++;
      const count = i - start;
      if (count > 4 && !expanded.has(start)) {
        chunks.push(<button key={`fold-${start}`} className="diff-context pill-btn" onClick={() => setExpanded(old => new Set([...old, start]))}>展开 {count} 行未修改上下文</button>);
        continue;
      }
    } else i++;
    for (let j = start; j < i; j++) {
      const line = lines[j]!;
      chunks.push(<span key={j} className={line.startsWith('@@') ? 'hunk' : line.startsWith('+') && !line.startsWith('+++') ? 'plus' : line.startsWith('-') && !line.startsWith('---') ? 'minus' : ''}>{line || ' '}</span>);
    }
  }
  return <pre>{chunks}</pre>;
}

const LANDSCAPE_DARK = buildRidgelineLandscapeSvg(false);
const LANDSCAPE_LIGHT = buildRidgelineLandscapeSvg(true);

export function WorkDrawer(props: WorkDrawerProps) {
  const {
    mode,
    view,
    tab,
    touchedFiles,
    activeSessionKey,
    activeWorkspaceKey,
    selectedFilePath,
    fileDiff,
    fileDiffLoading,
    previewFile,
    previewLoading,
    previewError,
    onFindMessages,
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

  const [source, setSource] = useState(false);
  const [copyStatus, setCopyStatus] = useState('复制路径');
  const [liveWide, setLiveWide] = useState(true);
  const [liveUrl, setLiveUrl] = useState('');
  const [activeIframeUrl, setActiveIframeUrl] = useState('');

  const rId = rootId(view);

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
      } else if (item.kind === 'deliver') {
        out.push({
          key: `tr_${item.seq}`,
          actorId: item.from,
          title: '验收交付',
          text: item.text,
          time,
        });
      }
    }
    return out;
  }, [view]);

  const previewableFiles = useMemo(
    () =>
      touchedFiles.filter((f) =>
        /\.(html?|svg|md|markdown|json|css|tsx?|jsx?|txt)$/i.test(f.path),
      ),
    [touchedFiles],
  );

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

        {!activeIframeUrl && previewFile && <div className="tools">
          <button className="pill-btn" onClick={() => onLoadPreviewFile(previewFile.path, true)}>刷新文件</button>
          <button className={`pill-btn ${source ? 'on' : ''}`} aria-pressed={source} onClick={() => setSource(v => !v)}>{source ? '查看预览' : '查看源码'}</button>
          <button className="pill-btn" onClick={async () => { try { await navigator.clipboard.writeText(previewFile.path); setCopyStatus('已复制'); } catch { setCopyStatus('复制失败'); } }}>{copyStatus}</button>
        </div>}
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
            <div role="alert" className="r" style={{ padding: 16 }}>{previewError}</div>
          ) : previewFile ? (
            source ? <div className="source-preview"><CodeBlock key={previewFile.path} text={previewFile.content} language={previewFile.path.split('.').pop()} numbered /></div> : isHtml || isSvg ? (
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
                <CodeBlock key={previewFile.path} text={previewFile.content} language={previewFile.path.split('.').pop()} numbered />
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
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Avatar face={owner.face} cls={owner.cls} sm />
            <b style={{ color: owner.color }}>{owner.name}</b>
            <span className="mono d">{f.dir + f.name}</span>
          </div>
          <pre>
            {lines.map((l, idx) => (
              <span
                key={idx}
                className={l.startsWith('+') ? 'plus' : l.startsWith('-') ? 'minus' : ''}
              >
                {l}
              </span>
            ))}
          </pre>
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
    const attachmentRouting = (activeSessionKey || activeWorkspaceKey)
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
            <FileChanges view={view} files={touchedFiles} selected={activeEntry?.path ?? ''} onSelect={onSelectLiveFile} />
            {activeEntry && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                {ownerVis && ownerMember && (
                  <>
                    <Avatar face={ownerVis.face} cls={ownerVis.cls} sm />
                    <b style={{ color: ownerVis.color }}>{actorLabel(view, ownerMember.id)} · 操作记录</b>
                  </>
                )}
                <span className="mono d">{activeEntry.path}</span>
                <button className="pill-btn" onClick={async () => { try { await navigator.clipboard.writeText(activeEntry.path); setCopyStatus('已复制'); } catch { setCopyStatus('复制失败'); } }}>{copyStatus}</button>
                <button className="pill-btn" onClick={() => onFindMessages(activeEntry.path)}>关联消息</button>
                <button className="pill-btn" onClick={() => { onLoadPreviewFile(activeEntry.path); onSelectTab('preview'); }}>预览</button>
                <button
                  className="pill-btn"
                  style={{ marginLeft: 'auto' }}
                  onClick={onRefreshLiveDiff}
                  title="重新拉取 Git 变更差异"
                >
                  <Icon name="refresh" />
                  <span>刷新</span>
                </button>
              </div>
            )}
            {fileDiffLoading ? (
              <div className="d mono" style={{ marginTop: 14 }}>
                正在加载变更差异…
              </div>
            ) : (
              <>
              {fileDiff?.isDiff && <div className="diff-stats"><span className="g">+{fileDiff.additions ?? fileDiff.lines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length}</span><span className="r">−{fileDiff.deletions ?? fileDiff.lines.filter(l => l.startsWith('-') && !l.startsWith('---')).length}</span><small>{fileDiff.truncated ? '差异已截断 · 可在预览中查看文件' : '当前 Git 差异'}</small></div>}
              {fileDiff && !fileDiff.isDiff && <p className="change-note">当前文件内容预览（无可展示的 Git 文本差异）{fileDiff.truncated ? ' · 内容已截断，请打开预览查看' : ''}</p>}
              <DiffPatch key={fileDiff?.path ?? ''} lines={fileDiff?.lines ?? ['(请选择文件查看差异)']} />
              </>
            )}
          </>
        )}
      </div>
    );
  };

  const renderTrace = () => {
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
          <div style={{ fontWeight: 600, marginBottom: 14 }}>决策与变更追溯</div>
          {nodes.map(([_, w, title, text, t], idx) => (
            <div
              className="trace"
              key={idx}
              style={{ '--tone': w === -1 ? 'var(--y)' : DEMO_CREW[w]!.color } as React.CSSProperties}
            >
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <b>{w === -1 ? '你' : DEMO_CREW[w]!.name}</b>
                <span className="mu">{title}</span>
                <span className="d mono" style={{ marginLeft: 'auto', fontSize: 11 }}>
                  {t}
                </span>
              </div>
              <p>{text}</p>
            </div>
          ))}
        </div>
      );
    }

    return (
      <div className="scroll sheet">
        <div style={{ display: 'flex', alignItems: 'center', marginBottom: 12, gap: 8 }}>
          <span style={{ fontWeight: 600 }}>并行泳道与决策追溯</span>
          <button
            className="pill-btn"
            style={{ marginLeft: 'auto' }}
            onClick={onExportTrace}
            title="导出离线 HTML 甘特轨迹报告"
          >
            <Icon name="external" />
            <span>导出 HTML 报告</span>
          </button>
        </div>

        <div style={{ marginBottom: 16 }}>
          <LedgerView
            mode={mode}
            view={view}
            touchedFiles={touchedFiles}
            demoStep={demoStep}
            active={view.status === 'running'}
          />
        </div>

        <div style={{ fontWeight: 600, fontSize: 12.5, color: 'var(--mute)', marginBottom: 10 }}>关键协作里程碑</div>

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
                  <b>{n.isUser ? '你' : actorLabel(view, n.actorId)}</b>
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
