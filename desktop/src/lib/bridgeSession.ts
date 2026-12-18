export type BridgePhase =
  | { kind: 'booting'; workspace?: string; stage: 'ipc' | 'spawning' | 'hydrating' }
  | { kind: 'ready' }
  | { kind: 'switching_workspace'; targetWorkspace: string }
  | { kind: 'reconnecting'; pendingRunId: string | null }
  | { kind: 'error'; message: string; pendingRunId: string | null };

export function isBridgeReady(phase: BridgePhase): boolean {
  return phase.kind === 'ready';
}

export function isBridgeLoading(phase: BridgePhase): boolean {
  return phase.kind === 'booting' || phase.kind === 'switching_workspace' || phase.kind === 'reconnecting';
}

/**
 * Pure frame routing policy: decides whether an incoming session-scoped frame
 * should be applied to the currently focused view.
 *
 * Strict rule: a frame NEVER steals focus on an empty canvas (`activeRunId === ''`)
 * or when its `runId` differs from `activeRunId`. Only explicit user actions
 * (select run, startGoal response, reset) may mutate `activeRunId`.
 */
export function shouldAcceptRunFrame(
  activeRunId: string,
  frameRunId: string | undefined | null,
  activeSessionKey?: string | null,
  frameSessionKey?: string | undefined | null,
): boolean {
  const focusSession = typeof activeSessionKey === 'string' ? activeSessionKey.trim() : '';
  const incomingSession = typeof frameSessionKey === 'string' ? frameSessionKey.trim() : '';
  if (focusSession && incomingSession) {
    return incomingSession === focusSession;
  }
  const focus = activeRunId.trim();
  const incoming = typeof frameRunId === 'string' ? frameRunId.trim() : '';
  if (!focus && !focusSession) return false;
  if (incomingSession && !focusSession) return false;
  if (!incoming) return true;
  return incoming === focus;
}

/** Decide whether a `bridge_error` frame applies to the currently focused session. */
export function shouldSurfaceBridgeError(
  activeRunId: string,
  errorRunId: string | undefined | null,
  activeSessionKey?: string | null,
  errorSessionKey?: string | undefined | null,
): boolean {
  const focusSession = typeof activeSessionKey === 'string' ? activeSessionKey.trim() : '';
  const incomingSession = typeof errorSessionKey === 'string' ? errorSessionKey.trim() : '';
  if (incomingSession) {
    if (focusSession) return incomingSession === focusSession;
    const focus = activeRunId.trim();
    const incoming = typeof errorRunId === 'string' ? errorRunId.trim() : '';
    return Boolean(focus && incoming && incoming === focus);
  }
  const incoming = typeof errorRunId === 'string' ? errorRunId.trim() : '';
  if (!incoming) return true;
  return incoming === activeRunId.trim();
}

/** Decide whether a `run_deleted` frame should clear the currently focused canvas. */
export function shouldResetOnRunDeleted(
  activeRunId: string,
  deletedRunId: string | undefined | null,
  activeSessionKey?: string | null,
  deletedSessionKey?: string | undefined | null,
): boolean {
  const focusSession = typeof activeSessionKey === 'string' ? activeSessionKey.trim() : '';
  const deletedSession = typeof deletedSessionKey === 'string' ? deletedSessionKey.trim() : '';
  if (focusSession && deletedSession) {
    return focusSession === deletedSession;
  }
  const focus = activeRunId.trim();
  const deleted = typeof deletedRunId === 'string' ? deletedRunId.trim() : '';
  return Boolean(focus && deleted && focus === deleted);
}

/** Gates sends until the replacement bridge has restored the selected session. */
export class BridgeSession {
  ready = false;
  private resumeRun: string | null = null;
  private generation = 0;

  begin(runId: string | null): void {
    this.disconnect();
    this.resumeRun = runId;
  }

  disconnect(): void {
    this.generation++;
    this.ready = false;
  }

  get pendingRun(): string | null {
    return this.resumeRun;
  }

  /** Fast-path completion when no session needs to be restored after `ready`. */
  markReadyImmediate(): void {
    if (this.resumeRun) return;
    this.ready = true;
  }

  async restore(switchSession: (runId: string) => Promise<unknown>, validateSnapshot?: () => void): Promise<boolean> {
    const generation = this.generation;
    const runId = this.resumeRun;
    try {
      if (runId) await switchSession(runId);
    } catch (error) {
      if (generation !== this.generation) return false;
      throw error;
    }
    if (generation !== this.generation) return false;
    validateSnapshot?.();
    this.resumeRun = null;
    this.ready = true;
    return true;
  }

  assertReady(): void {
    if (!this.ready) throw new Error('后台尚未连接或会话正在恢复，请稍后重试');
  }
}
