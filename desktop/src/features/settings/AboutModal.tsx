import React, { useState } from 'react';
import { BrandLogo } from '../../ui/BrandLogo';
import { Dialog } from '../../ui/Dialog';
import { Icon } from '@claw-web/components/Icons';
import { MarkdownText } from '@claw-web/components/MarkdownText';
import { formatAssetSize, GITHUB_REPO, GITHUB_REPO_URL, pickDesktopDownloadAsset } from './updateCheck';
import type { UpdateCheckResult } from '../../bridge/types';

export interface AboutModalProps {
  appVersion: string;
  repoUrl: string;
  updateInfo: UpdateCheckResult | null;
  checking: boolean;
  onCheckUpdate: () => Promise<void>;
  onOpenExternal: (url: string) => Promise<void>;
  onClose: () => void;
}

function formatCheckedTime(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatReleaseDate(iso?: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString();
}

export function AboutModal({
  appVersion,
  repoUrl,
  updateInfo,
  checking,
  onCheckUpdate,
  onOpenExternal,
  onClose,
}: AboutModalProps) {
  const [copiedCmd, setCopiedCmd] = useState(false);
  const resolvedRepoUrl = repoUrl || GITHUB_REPO_URL;
  const recommendedAsset = updateInfo?.assets?.length ? pickDesktopDownloadAsset(updateInfo.assets) : undefined;
  const assetSize = recommendedAsset ? formatAssetSize(recommendedAsset.size) : '';

  const handleCopyCliCmd = async () => {
    try {
      await navigator.clipboard.writeText('clawminions update');
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1800);
    } catch {
      /* clipboard may be blocked in non-secure context */
    }
  };

  return (
    <Dialog title="版本信息与更新" className="about-card" onClose={onClose}>
      <div className="modal-head">
        <strong>版本信息与更新</strong>
        <span style={{ flex: 1 }} />
        <button className="icon-btn" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>

      <div className="modal-body">
        <div className="about-hero">
          <div className="about-brand-icon" aria-hidden="true">
            <BrandLogo variant="flag" />
          </div>
          <div className="about-hero-meta">
            <div className="about-title-row">
              <strong>ClawMinions Desktop</strong>
              <span className="tagv mono">v{appVersion}</span>
            </div>
            <div className="about-sub">
              动态多智能体协作工作台 · 启动时自动检测 GitHub 最新版本
            </div>
            <button
              type="button"
              className="about-link mono"
              onClick={() => void onOpenExternal(resolvedRepoUrl)}
            >
              <span>{GITHUB_REPO}</span>
              <Icon name="external" className="ico-xs" />
            </button>
          </div>
        </div>

        <div className="fsec">
          <div className="fsec-head">
            <strong>更新状态</strong>
            <span style={{ flex: 1 }} />
            {updateInfo?.checkedAt && !checking && (
              <span className="d mono" style={{ fontSize: 'var(--text-xs)' }}>
                上次检查 {formatCheckedTime(updateInfo.checkedAt)}
              </span>
            )}
          </div>

          {checking ? (
            <div className="about-status">
              <Icon name="refresh" className="ico-xs about-spin" />
              <span>正在连接 GitHub 检查最新版本…</span>
            </div>
          ) : updateInfo?.status === 'update-available' && updateInfo.latestVersion ? (
            <div className="about-status is-update">
              <div className="about-status-head">
                <span className="g">发现新版本 v{updateInfo.latestVersion}</span>
                {updateInfo.publishedAt && (
                  <span className="d mono" style={{ fontSize: 'var(--text-xs)' }}>
                    发布于 {formatReleaseDate(updateInfo.publishedAt)}
                  </span>
                )}
              </div>
              <div className="d" style={{ fontSize: 'var(--text-xs)' }}>
                当前版本 v{updateInfo.currentVersion} → 最新版本 v{updateInfo.latestVersion}
              </div>
              {updateInfo.releaseNotes && (
                <div className="about-notes">
                  <MarkdownText text={updateInfo.releaseNotes} />
                </div>
              )}
              <div className="about-actions">
                {recommendedAsset && (
                  <button
                    type="button"
                    className="send-pill"
                    onClick={() => void onOpenExternal(recommendedAsset.downloadUrl)}
                  >
                    <Icon name="download" className="ico-xs" />
                    <span>下载安装包{assetSize ? ` (${assetSize})` : ''}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={recommendedAsset ? 'play-btn' : 'send-pill'}
                  onClick={() => void onOpenExternal(updateInfo.releaseUrl)}
                >
                  <Icon name="external" className="ico-xs" />
                  <span>查看发布页</span>
                </button>
              </div>
            </div>
          ) : updateInfo?.status === 'up-to-date' ? (
            <div className="about-status is-ok">
              <div className="about-status-head">
                <Icon name="check" className="ico-xs" />
                <span>当前已是最新版本 (v{updateInfo.currentVersion})</span>
              </div>
            </div>
          ) : updateInfo?.status === 'not-published' ? (
            <div className="about-status">
              <div className="about-status-head">
                <span>尚未检测到公开 Release 版本</span>
              </div>
              <div className="d" style={{ fontSize: 'var(--text-xs)', lineHeight: 1.55 }}>
                仓库 <code className="mono">{GITHUB_REPO}</code> 暂未上传或尚未发布 Release。项目发布后，每次启动桌面端与 TUI 将自动检测新版本。
              </div>
            </div>
          ) : updateInfo?.status === 'error' ? (
            <div className="about-status is-warn">
              <div className="about-status-head">
                <span>检查更新失败</span>
              </div>
              <div className="d mono" style={{ fontSize: 'var(--text-xs)', wordBreak: 'break-word' }}>
                {updateInfo.error || '无法连接 GitHub Releases API'}
              </div>
            </div>
          ) : (
            <div className="about-status">
              <span>点击下方「检查更新」获取 GitHub 最新发布信息。</span>
            </div>
          )}
        </div>

        <div className="fsec">
          <div className="fsec-head">
            <strong>终端 CLI / TUI 更新命令</strong>
          </div>
          <div className="about-cli-row">
            <code className="mono">clawminions update</code>
            <button type="button" className="play-btn" onClick={() => void handleCopyCliCmd()}>
              <Icon name={copiedCmd ? 'check' : 'copy'} className="ico-xs" />
              <span>{copiedCmd ? '已复制' : '复制'}</span>
            </button>
          </div>
        </div>

        <div className="about-footer">
          <button
            type="button"
            className="play-btn"
            onClick={() => void onOpenExternal(resolvedRepoUrl)}
          >
            <Icon name="external" className="ico-xs" />
            <span>GitHub 仓库</span>
          </button>
          <span style={{ flex: 1 }} />
          <button
            type="button"
            className="send-pill"
            disabled={checking}
            data-initial-focus
            onClick={() => void onCheckUpdate()}
          >
            <Icon name="refresh" className={`ico-xs ${checking ? 'about-spin' : ''}`} />
            <span>{checking ? '检查中…' : '立即检查更新'}</span>
          </button>
        </div>
      </div>
    </Dialog>
  );
}
