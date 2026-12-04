import { truncateAnsi } from './width.js';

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

export class DifferentialScreen {
  private prevLines: string[] = [];
  private prevCols = 0;
  private prevRows = 0;
  private active = false;
  private lastOscKey = '';
  private lastTitle = '';
  private keepInput = false;

  constructor(
    private readonly out: NodeJS.WriteStream = process.stdout,
    private readonly inp: NodeJS.ReadStream = process.stdin,
  ) {}

  get columns(): number {
    return Math.max(40, this.out.columns ?? 100);
  }

  get rows(): number {
    return Math.max(12, this.out.rows ?? 30);
  }

  /**
   * Enter the alternate screen. With `keepInput`, raw mode / stdin flow belong to the caller (the inline chat)
   * and are left untouched on leave, so the overlay can return to the conversation seamlessly.
   */
  enter(onKeyChunk: (chunk: string) => void, onResize: () => void, options: { keepInput?: boolean } = {}): () => void {
    if (this.active) return () => {};
    this.active = true;
    this.keepInput = Boolean(options.keepInput);
    this.prevLines = [];
    this.out.write('\x1b[?1049h\x1b[?25l\x1b[?2004h\x1b[2J\x1b[H');
    if (!this.keepInput) {
      if (this.inp.isTTY) this.inp.setRawMode(true);
      this.inp.setEncoding('utf8');
      this.inp.resume();
    }

    const dataHandler = (chunk: string | Buffer) => {
      onKeyChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    };
    const resizeHandler = () => {
      this.prevLines = [];
      onResize();
    };
    this.inp.on('data', dataHandler);
    this.out.on('resize', resizeHandler);

    return () => {
      this.inp.off('data', dataHandler);
      this.out.off('resize', resizeHandler);
      this.leave();
    };
  }

  render(lines: readonly string[]): void {
    if (!this.active) return;
    const cols = this.columns;
    const rows = this.rows;
    const resized = cols !== this.prevCols || rows !== this.prevRows;
    if (resized) {
      this.prevCols = cols;
      this.prevRows = rows;
      this.prevLines = [];
    }

    let buf = '\x1b[?2026h';
    if (resized) buf += '\x1b[2J';

    let changed = false;
    for (let r = 0; r < rows; r++) {
      const clipped = truncateAnsi(lines[r] ?? '', cols);
      if (this.prevLines[r] !== clipped) {
        buf += `\x1b[${r + 1};1H\x1b[2K${clipped}`;
        this.prevLines[r] = clipped;
        changed = true;
      }
    }
    buf += '\x1b[?2026l';
    if (changed || resized) this.out.write(buf);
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

  leave(): void {
    if (!this.active) return;
    this.active = false;
    if (this.keepInput) {
      this.out.write('\x1b[?1049l');
      return;
    }
    if (this.inp.isTTY) {
      try { this.inp.setRawMode(false); } catch { /* ignore on closed stdin */ }
    }
    this.inp.pause();
    const clearOsc = this.lastOscKey ? encodeOsc7501('clear') : '';
    const resetTitle = this.lastTitle ? '\x1b]0;\x07' : '';
    this.out.write(`${clearOsc}${resetTitle}\x1b[?2004l\x1b[?25h\x1b[?1049l`);
  }
}
