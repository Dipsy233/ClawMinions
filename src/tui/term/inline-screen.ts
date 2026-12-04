import { encodeOsc7501, type OscProgramState } from './screen.js';
import { truncateAnsi, visWidth } from './width.js';

/**
 * Inline renderer: finished lines go into the terminal's normal scrollback (native scroll, copy and
 * they survive exit); only a small live region at the bottom (input + status) is redrawn in place.
 */
export class InlineScreen {
  private active = false;
  /** Rows the live region occupied at the last draw (re-measured on resize). */
  private liveWidths: number[] = [];
  /** Row inside the live region where the hardware cursor was parked (the input line). */
  private cursorRow = 0;
  private lastCols = 0;
  private lastOscKey = '';
  private lastTitle = '';
  private dataHandler?: (chunk: string | Buffer) => void;
  private resizeHandler?: () => void;

  constructor(
    private readonly out: NodeJS.WriteStream = process.stdout,
    private readonly inp: NodeJS.ReadStream = process.stdin,
  ) {}

  get columns(): number {
    return Math.max(40, this.out.columns ?? 100);
  }

  start(onKeyChunk: (chunk: string) => void, onResize: () => void): void {
    if (this.active) return;
    this.active = true;
    this.lastCols = this.columns;
    if (this.inp.isTTY) this.inp.setRawMode(true);
    this.inp.setEncoding('utf8');
    this.inp.resume();
    this.out.write('\x1b[?2004h');
    this.dataHandler = chunk => onKeyChunk(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    this.resizeHandler = () => onResize();
    this.inp.on('data', this.dataHandler);
    this.out.on('resize', this.resizeHandler);
  }

  /** Rows the previous live region occupies now, accounting for re-wrapping after a resize. */
  private rowsAbove(): number {
    const cols = this.columns;
    if (cols === this.lastCols) return this.cursorRow;
    let rows = 0;
    for (let i = 0; i < this.cursorRow; i++) rows += Math.max(1, Math.ceil((this.liveWidths[i] ?? 0) / cols));
    return rows;
  }

  /**
   * Append `history` above the live region, then redraw `live`.
   * `cursor` parks the hardware cursor (so IME popups appear at the input caret).
   */
  update(history: readonly string[], live: readonly string[], cursor?: { row: number; col: number }): void {
    if (!this.active) return;
    const cols = this.columns;
    let buf = '\x1b[?2026h\x1b[?25l\r';
    const up = this.rowsAbove();
    if (up > 0) buf += `\x1b[${up}A`;
    buf += '\x1b[J';
    for (const line of history) buf += `${line}\x1b[0m\x1b[K\r\n`;
    const clipped = live.map(l => truncateAnsi(l, cols - 1));
    buf += clipped.join('\r\n');
    this.liveWidths = clipped.map(l => visWidth(l));
    this.lastCols = cols;
    const last = Math.max(0, clipped.length - 1);
    if (cursor && cursor.row <= last) {
      const back = last - cursor.row;
      if (back > 0) buf += `\x1b[${back}A`;
      buf += `\r\x1b[${Math.min(cols - 1, cursor.col) + 1}G\x1b[?25h`;
      this.cursorRow = cursor.row;
    } else {
      this.cursorRow = last;
    }
    buf += '\x1b[?2026l';
    this.out.write(buf);
  }

  /** Erase the live region so another full-screen view (or the final summary) can take over. */
  clearLive(): void {
    if (!this.active) return;
    const up = this.rowsAbove();
    this.out.write(`\r${up > 0 ? `\x1b[${up}A` : ''}\x1b[J`);
    this.liveWidths = [];
    this.cursorRow = 0;
  }

  setWindowTitle(title: string): void {
    if (!this.active || title === this.lastTitle) return;
    this.lastTitle = title;
    this.out.write(`\x1b]0;${title.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 120)}\x07`);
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

  stop(): void {
    if (!this.active) return;
    this.clearLive();
    this.active = false;
    if (this.dataHandler) this.inp.off('data', this.dataHandler);
    if (this.resizeHandler) this.out.off('resize', this.resizeHandler);
    if (this.inp.isTTY) {
      try { this.inp.setRawMode(false); } catch { /* stdin already closed */ }
    }
    this.inp.pause();
    const clearOsc = this.lastOscKey ? encodeOsc7501('clear') : '';
    const resetTitle = this.lastTitle ? '\x1b]0;\x07' : '';
    this.out.write(`${clearOsc}${resetTitle}\x1b[?2004l\x1b[?25h`);
  }
}
