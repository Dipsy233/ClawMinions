import React from 'react';

interface ErrorBoundaryState {
  error: Error | null;
}

export interface AppErrorBoundaryProps {
  children: React.ReactNode;
}

export interface ScopedErrorBoundaryProps {
  children: React.ReactNode;
  scope?: string;
  onRetry?: () => void;
}

function formatErrorMessage(error: Error | null): string {
  if (!error) return '未知渲染错误';
  return error.message || String(error);
}

/**
 * Full-window resilient fallback boundary so an unexpected React render exception
 * never leaves the desktop workbench in a blank white/black screen.
 */
export class AppErrorBoundary extends React.Component<AppErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[ClawMinions] AppErrorBoundary caught render error:', error, info);
  }

  private handleRetry = () => {
    this.setState({ error: null });
  };

  private handleReload = () => {
    window.location.reload();
  };

  override render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="err-boundary-screen" role="alert" aria-live="assertive">
        <div className="err-boundary-card">
          <div className="err-boundary-kicker">
            <span className="err-boundary-dot" aria-hidden="true" />
            <strong>工作台界面遇到异常</strong>
          </div>
          <p className="err-boundary-desc">
            界面渲染发生未预期错误，后台运行账本与工作区文件不受影响。你可以尝试重新挂载视图或刷新窗口。
          </p>
          <pre className="err-boundary-detail mono">{formatErrorMessage(error)}</pre>
          <div className="err-boundary-actions">
            <button type="button" className="play-btn" onClick={this.handleRetry}>
              重试渲染
            </button>
            <button type="button" className="send-pill" onClick={this.handleReload}>
              刷新页面
            </button>
          </div>
        </div>
      </div>
    );
  }
}

/**
 * Panel-level error boundary so a local crash in one pane (e.g. diff preview,
 * markdown block, or extension slot) never brings down neighboring workbench panes.
 */
export class ScopedErrorBoundary extends React.Component<ScopedErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error(`[ClawMinions] ScopedErrorBoundary(${this.props.scope ?? 'pane'}) caught error:`, error, info);
  }

  private handleRetry = () => {
    this.setState({ error: null });
    this.props.onRetry?.();
  };

  override render(): React.ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="scoped-err-card" role="alert">
        <div className="scoped-err-head">
          <span className="err-boundary-dot" aria-hidden="true" />
          <strong>{this.props.scope ? `${this.props.scope}加载异常` : '面板渲染异常'}</strong>
          <button type="button" className="play-btn scoped-err-retry" onClick={this.handleRetry}>
            重试
          </button>
        </div>
        <div className="scoped-err-msg mono">{formatErrorMessage(error)}</div>
      </div>
    );
  }
}
