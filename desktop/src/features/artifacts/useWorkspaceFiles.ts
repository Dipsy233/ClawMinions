import { useCallback, useEffect, useRef, useState } from 'react';
import { transport, type SessionRoutingOptions } from '../../bridge/transport';
import type { FileDiffPayload, GitChangedFile, WorkspaceFilePayload } from '../../bridge/types';

// Request generations isolate selections, workspace resets and component lifetimes.
export function useWorkspaceFiles(
  enabled: boolean,
  notify: (message: string, error: boolean) => void,
  getRouting?: () => SessionRoutingOptions,
) {
  const gitRequest = useRef(0);
  const diffRequest = useRef(0);
  const previewRequest = useRef(0);
  const notifyRef = useRef(notify);
  notifyRef.current = notify;
  const routingRef = useRef(getRouting);
  routingRef.current = getRouting;
  const previewCache = useRef(new Map<string, { at: number; file: WorkspaceFilePayload }>());
  const [gitFiles, updateGitFiles] = useState<GitChangedFile[]>([]);
  // Workspace payloads and live pushes supersede outstanding polls, even within one workspace.
  const setGitFiles = useCallback((files: GitChangedFile[]) => {
    gitRequest.current++;
    updateGitFiles(files);
  }, []);
  const refreshGitFiles = useCallback(async () => {
    if (!enabled) return;
    const id = ++gitRequest.current;
    const workspaceKey = routingRef.current?.().workspaceKey;
    try {
      const files = await transport.listGitChangedFiles({ workspaceKey });
      if (id === gitRequest.current && workspaceKey === routingRef.current?.().workspaceKey) updateGitFiles(files);
    } catch { /* Non-Git workspaces may not have a change list. */ }
  }, [enabled]);
  const [selectedFilePath, setSelectedFilePath] = useState('');
  const [fileDiff, setFileDiff] = useState<FileDiffPayload | null>(null);
  const [fileDiffLoading, setFileDiffLoading] = useState(false);
  const [diffMoreLoading, setDiffMoreLoading] = useState(false);
  const [previewFile, setPreviewFile] = useState<WorkspaceFilePayload | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');
  const clearFiles = useCallback(() => {
    diffRequest.current++;
    previewRequest.current++;
    previewCache.current.clear();
    setSelectedFilePath('');
    setFileDiff(null);
    setPreviewFile(null);
    setPreviewError('');
    setFileDiffLoading(false);
    setDiffMoreLoading(false);
    setPreviewLoading(false);
  }, []);
  useEffect(() => {
    if (!enabled) clearFiles();
    return () => { gitRequest.current++; diffRequest.current++; previewRequest.current++; };
  }, [enabled, clearFiles]);
  const loadLiveFileDiff = useCallback(async (path: string) => {
    if (!enabled || !path) return;
    const id = ++diffRequest.current;
    setSelectedFilePath(path);
    // The previous generation's finally block can no longer clear its loading state.
    setDiffMoreLoading(false);
    setFileDiff(null);
    setFileDiffLoading(true);
    try {
      const result = await transport.getFileDiff(path, routingRef.current?.());
      if (id === diffRequest.current) setFileDiff(result);
    } catch (error) {
      if (id === diffRequest.current) setFileDiff({ path, op: 'M', isDiff: false, lines: [`读取差异失败: ${String(error)}`] });
    } finally {
      if (id === diffRequest.current) setFileDiffLoading(false);
    }
  }, [enabled]);
  const loadMoreDiff = async () => {
    if (!fileDiff?.truncated || fileDiff.nextOffset === undefined || diffMoreLoading) return;
    const id = diffRequest.current;
    setDiffMoreLoading(true);
    try {
      const next = await transport.getFileDiff(fileDiff.path, { ...routingRef.current?.(), offset: fileDiff.nextOffset });
      if (id === diffRequest.current) setFileDiff(previous => previous ? { ...next, lines: [...previous.lines, ...next.lines] } : next);
    } catch (error) {
      if (id === diffRequest.current) notifyRef.current(`加载差异失败: ${String(error)}`, true);
    } finally { if (id === diffRequest.current) setDiffMoreLoading(false); }
  };
  const loadLivePreviewFile = useCallback(async (path: string, refresh = false) => {
    if (!enabled || !path) return;
    const id = ++previewRequest.current;
    setPreviewError('');
    const cached = previewCache.current.get(path);
    if (!refresh && cached && Date.now() - cached.at < 5000) {
      setPreviewFile(cached.file);
      setPreviewLoading(false);
      return;
    }
    setPreviewLoading(true);
    try {
      const result = await transport.readWorkspaceFile(path, routingRef.current?.());
      if (id === previewRequest.current) {
        // Keep at most eight small previews; workspace resets invalidate the whole cache.
        previewCache.current.delete(path);
        previewCache.current.set(path, { at: Date.now(), file: result });
        if (previewCache.current.size > 8) previewCache.current.delete(previewCache.current.keys().next().value!);
        setPreviewFile(result);
      }
    } catch (error) {
      if (id === previewRequest.current) {
        const message = `读取 ${path} 失败: ${String(error)}`;
        setPreviewFile(null);
        setPreviewError(message);
        notifyRef.current(message, true);
      }
    } finally {
      if (id === previewRequest.current) setPreviewLoading(false);
    }
  }, [enabled]);
  return {
    gitFiles, setGitFiles, refreshGitFiles, clearFiles,
    selectedFilePath, fileDiff, fileDiffLoading, diffMoreLoading, loadMoreDiff, loadLiveFileDiff,
    previewFile, previewLoading, previewError, loadLivePreviewFile,
  };
}
