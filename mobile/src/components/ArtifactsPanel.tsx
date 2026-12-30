import { useEffect, useRef, useState } from 'react';
import { getTouchedFileOwners, type RunView } from '@claw-view';
import { actorLabel } from '@claw-web/lib/format';
import type { ArtifactDiffPayload, ArtifactPreview } from '../types/lan';
import { Icon } from '@claw-web/components/Icons';

export interface ArtifactsPanelProps {
  view: RunView;
  initialPath?: string;
  readFile: (path: string) => Promise<ArtifactPreview>;
  readDiff?: (path: string) => Promise<ArtifactDiffPayload>;
  listFiles?: () => Promise<Array<{ path: string; op?: 'A' | 'M' | 'D'; status?: string; additions?: number; deletions?: number }>>;
  onBack: () => void;
}

export function ArtifactsPanel({ view, initialPath, readFile, readDiff, listFiles, onBack }: ArtifactsPanelProps) {
  const [preview, setPreview] = useState<ArtifactPreview>();
  const [diffPayload, setDiffPayload] = useState<ArtifactDiffPayload>();
  const [viewMode, setViewMode] = useState<'diff' | 'full'>('diff');
  const [wrapLines, setWrapLines] = useState(true);
  const [gitStats, setGitStats] = useState<Record<string, { op: string; additions?: number; deletions?: number }>>({});
  const [listLoading, setListLoading] = useState(Boolean(listFiles));
  const [listError, setListError] = useState('');
  const [listRetry, setListRetry] = useState(0);
  const [selectedPath, setSelectedPath] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const reqId = useRef(0);

  useEffect(() => () => { ++reqId.current; }, []);

  useEffect(() => {
    if (!listFiles) {
      setListLoading(false);
      setListError('');
      return;
    }
    let alive = true;
    setListLoading(true);
    setListError('');
    void listFiles().then(rows => {
      if (!alive) return;
      if (!Array.isArray(rows)) throw new Error('文件列表响应无效');
      const map: Record<string, { op: string; additions?: number; deletions?: number }> = {};
      for (const r of rows) {
        const p = r.path.replace(/\\/g, '/');
        map[p] = { op: r.op || r.status || 'M', additions: r.additions, deletions: r.deletions };
      }
      setGitStats(map);
    }).catch(reason => {
      if (alive) setListError((reason instanceof Error ? reason.message : String(reason)) || '未知错误');
    }).finally(() => {
      if (alive) setListLoading(false);
    });
    return () => { alive = false; };
  }, [listFiles, view.seq, listRetry]);

  function closePreview() {
    ++reqId.current;
    setSelectedPath('');
    setPreview(undefined);
    setDiffPayload(undefined);
    setError('');
  }

  // Intercept Android hardware/gesture back when viewing a single file so user returns to file list instead of closing panel!
  useEffect(() => {
    if (!selectedPath) return;
    const onBackEvent = (event: Event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      closePreview();
    };
    window.addEventListener('android-back', onBackEvent, true);
    return () => window.removeEventListener('android-back', onBackEvent, true);
  }, [selectedPath]);

  const ownersByFile = getTouchedFileOwners(view);
  const files = [...new Set([...ownersByFile.keys(), ...Object.keys(gitStats)])];

  async function open(path: string) {
    const token = ++reqId.current;
    setSelectedPath(path);
    setPreview(undefined);
    setDiffPayload(undefined);
    setError('');
    setLoading(true);
    try {
      const [diffRes, fileRes] = await Promise.allSettled([
        readDiff ? readDiff(path) : Promise.reject(new Error('no diff rpc')),
        readFile(path),
      ]);
      if (token !== reqId.current) return;
      const gotDiff = diffRes.status === 'fulfilled' ? diffRes.value : undefined;
      const gotFile = fileRes.status === 'fulfilled' ? fileRes.value : undefined;
      if (gotDiff) setDiffPayload(gotDiff);
      if (gotFile) setPreview(gotFile);
      const hasDiffContent = Boolean(gotDiff && (gotDiff.diff?.trim() || gotDiff.lines?.length));
      setViewMode(hasDiffContent ? 'diff' : 'full');
      if (!gotDiff && !gotFile) {
        const reason = fileRes.status === 'rejected' ? fileRes.reason : diffRes.status === 'rejected' ? diffRes.reason : '读取失败';
        setError(reason instanceof Error ? reason.message : String(reason));
      }
    } finally {
      if (token === reqId.current) setLoading(false);
    }
  }

  const diffLines = diffPayload?.lines ?? (diffPayload?.diff ? diffPayload.diff.split(/\r?\n/) : []);
  const hasDiff = diffLines.length > 0;

  useEffect(() => {
    if (initialPath) {
      void open(initialPath);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPath]);

  return (
    <div className="page-shell">
      <header className="nav-bar">
        <button type="button" className="nav-icon-btn" onClick={selectedPath ? closePreview : onBack} aria-label="返回">
          <Icon name="back" />
        </button>
        <div className="nav-title-block">
          <strong>{selectedPath ? selectedPath.split('/').pop() : '工作区产物与变更'}</strong>
          <small>{selectedPath ? selectedPath : `当前会话变更 · ${files.length} 个文件`}</small>
        </div>
      </header>

      <div className="page-scroll artifacts-body">
        {!selectedPath ? (
          <>
            {listLoading && <p className="sync-banner" role="status">正在加载文件列表…</p>}
            {listError && (
              <div className="alert-banner" role="alert">
                <p>加载文件列表失败：{listError}</p>
                <p>当前列表可能不完整，已保留已知文件。</p>
                <button type="button" className="btn-ghost" onClick={() => setListRetry(value => value + 1)}>
                  重试加载文件列表
                </button>
              </div>
            )}
            {files.length === 0 ? (!listLoading && !listError && (
              <div className="empty-card">
                <Icon name="folder" className="empty-ico" />
                <strong>暂无变更文件</strong>
                <p>协作成员写入或修改工作区文件后会在此实时列出并支持 Diff 查看。</p>
              </div>
            )) : (
              <div className="list-group">
                {files.map(file => {
                  const slash = file.lastIndexOf('/');
                  const name = slash >= 0 ? file.slice(slash + 1) : file;
                  const dir = slash >= 0 ? file.slice(0, slash + 1) : '';
                  const owners = ownersByFile.get(file)?.map(id => actorLabel(view, id)).join('、');
                  const stat = gitStats[file];
                  const op = stat?.op || 'M';
                  return (
                    <button key={file} type="button" className="artifact-row" onClick={() => void open(file)}>
                      <span className={`artifact-op-badge is-${op.toLowerCase()}`}>{op}</span>
                      <span className="artifact-copy">
                        <strong>{name}</strong>
                        <small>{dir || '根目录'}{owners ? ` · ${owners}` : ''}</small>
                      </span>
                      {(stat?.additions !== undefined || stat?.deletions !== undefined) && (
                        <span className="artifact-stat-nums">
                          {stat.additions ? <em className="plus">+{stat.additions}</em> : null}
                          {stat.deletions ? <em className="minus">-{stat.deletions}</em> : null}
                        </span>
                      )}
                      <Icon name="right" className="ico-xs chevron" />
                    </button>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="artifact-preview">
            {loading && <div className="empty-card"><p>正在加载变更差异…</p></div>}
            {error && <p role="alert" className="alert-banner">{error}</p>}
            {!loading && (hasDiff || preview) && (
              <>
                <div className="preview-toolbar">
                  <div className="preview-seg-group">
                    {hasDiff && (
                      <button
                        type="button"
                        className={`preview-seg-btn ${viewMode === 'diff' ? 'is-on' : ''}`}
                        onClick={() => setViewMode('diff')}
                      >
                        变更 Diff
                        {(diffPayload?.additions || diffPayload?.deletions) ? (
                          <span className="artifact-stat-nums">
                            {diffPayload.additions ? <em className="plus">+{diffPayload.additions}</em> : null}
                            {diffPayload.deletions ? <em className="minus">-{diffPayload.deletions}</em> : null}
                          </span>
                        ) : null}
                      </button>
                    )}
                    {preview && (
                      <button
                        type="button"
                        className={`preview-seg-btn ${viewMode === 'full' || !hasDiff ? 'is-on' : ''}`}
                        onClick={() => setViewMode('full')}
                      >
                        完整源码 ({preview.size.toLocaleString()} B)
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`preview-wrap-btn ${wrapLines ? 'is-on' : ''}`}
                    onClick={() => setWrapLines(v => !v)}
                  >
                    {wrapLines ? '自动折行' : '横向滚动'}
                  </button>
                </div>

                {viewMode === 'diff' && hasDiff ? (
                  <pre className={`preview-code is-diff ${wrapLines ? 'is-wrap' : ''}`}>
                    {diffLines.map((line, idx) => {
                      const cls = line.startsWith('@@')
                        ? 'diff-hunk'
                        : line.startsWith('+') && !line.startsWith('+++')
                          ? 'diff-add'
                          : line.startsWith('-') && !line.startsWith('---')
                            ? 'diff-del'
                            : 'diff-ctx';
                      return <span key={idx} className={`diff-line ${cls}`}>{line || ' '}</span>;
                    })}
                  </pre>
                ) : preview ? (
                  <pre className={`preview-code ${wrapLines ? 'is-wrap' : ''}`}><code>{preview.content}</code></pre>
                ) : null}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
