export type OscProgramState = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'clear';

export function encodeOsc7501(state: OscProgramState, message?: string): string {
  const parts = [`state=${state}`, 'app=clawminions'];
  if (state === 'blocked') parts.push('kind=question');
  if (message) {
    const safe = message.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
    if (safe) parts.push(`msg=${Buffer.from(safe, 'utf8').toString('base64')}`);
  }
  return `\x1b]7501;${parts.join(':')}\x1b\\`;
}

/** Terminal I/O shared by scrollback and alternate-screen layouts. */
export abstract class TerminalScreen {
  protected active = false;
  private lastOscKey = '';
  private lastTitle = '';

  constructor(
    protected readonly out: NodeJS.WriteStream = process.stdout,
    protected readonly inp: NodeJS.ReadStream = process.stdin,
  ) {}

  get columns(): number {
    return Math.max(40, this.out.columns ?? 100);
  }

  setWindowTitle(title: string): void {
    if (!this.active || title === this.lastTitle) return;
    this.lastTitle = title;
    const safe = title.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120);
    this.out.write(`\x1b]0;${safe}\x07`);
  }

  setProgramStatus(state: OscProgramState, message?: string): void {
    if (!this.active) return;
    const key = `${state}|${message ?? ''}`;
    if (key === this.lastOscKey) return;
    this.lastOscKey = key;
    this.out.write(encodeOsc7501(state, message));
  }

  bell(): void {
    if (this.active) this.out.write('\x07');
  }

  protected resetSignals(): string {
    const clearOsc = this.lastOscKey ? encodeOsc7501('clear') : '';
    const resetTitle = this.lastTitle ? '\x1b]0;\x07' : '';
    this.lastOscKey = '';
    this.lastTitle = '';
    return clearOsc + resetTitle;
  }
}
