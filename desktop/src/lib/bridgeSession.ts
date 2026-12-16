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
