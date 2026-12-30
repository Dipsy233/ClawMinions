import type { JsonObject } from '../../core/types/index.js';
import {
  checkAbort,
} from '../../shared/abort.js';
import {
  isReservedPart,
  notFound,
  RESERVED_DIRS,
  WAIT_HINT,
} from '../../workspace/index.js';

export { checkAbort, isReservedPart, notFound, RESERVED_DIRS, WAIT_HINT };
export class BoundedText {
  private head = '';
  private tail = '';
  totalChars = 0;
  constructor(readonly limit: number) {}
  add(text: string): void {
    this.totalChars += text.length;
    const half = Math.ceil(this.limit / 2);
    const need = half - this.head.length;
    if (need > 0) { this.head += text.slice(0, need); text = text.slice(need); }
    const tailSize = Math.floor(this.limit / 2);
    if (!tailSize || !text) return;
    // Trim in blocks: slicing every tiny append repeatedly flattens the entire tail.
    if (text.length >= tailSize) this.tail = text.slice(-tailSize);
    else {
      this.tail += text;
      if (this.tail.length >= 2 * tailSize) this.tail = this.tail.slice(-tailSize);
    }
  }
  /** Append an equally bounded fragment without counting omission markers as output. */
  append(fragment: BoundedText): void {
    const total = this.totalChars + fragment.totalChars;
    this.add(fragment.head);
    this.add(fragment.tail);
    this.totalChars = total;
  }
  get truncated(): boolean { return this.totalChars > this.limit; }
  text(guidance = 'Narrow the requested range, filter output, or redirect to a file and read selected lines.'): string {
    if (!this.truncated) return this.head + this.tail;
    const tail = this.tail.slice(-Math.floor(this.limit / 2));
    return `${this.head}\n\n[... ${this.totalChars - this.limit} characters omitted ...]\n${tail}\n[Output truncated. ${guidance}]`;
  }
}

export function textArg(args: JsonObject, key: string): string {
  if (typeof args[key] !== 'string') throw new Error(`${key} must be a string`);
  return args[key] as string;
}
export function integer(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}
export const IGNORED_TREE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'target',
]);
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SEARCH_CONCURRENCY = 16;
export const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
export const isTempArtifact = (name: string): boolean => (process.platform === 'win32' ? name.toLowerCase() : name).startsWith('.claw-tmp-');

/** Strip ANSI escape codes and collapse bare-CR progress-bar overwrites so noisy terminal output stays token-lean. */
export function cleanShellOutput(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\r')) return text;
  const noAnsi = text.replace(ANSI_ESCAPE, '');
  return collapseProgress(noAnsi.replace(/\r\n/g, '\n'));
}

function collapseProgress(text: string): string {
  if (!text.includes('\r')) return text;
  return text.split('\n')
    .map(line => {
      const lastCr = line.lastIndexOf('\r');
      return lastCr >= 0 ? line.slice(lastCr + 1) : line;
    })
    .join('\n');
}

/** Stream-safe line/chunk wrapper that strips ANSI codes and collapses progress-bar \r frames before BoundedText. */
export class CleanShellBuffer {
  private readonly bounded: BoundedText;
  private pendingLine: BoundedText;
  private pendingCr = false;
  private pendingAnsi = '';
  constructor(limit: number) {
    this.bounded = new BoundedText(limit);
    this.pendingLine = new BoundedText(limit);
  }
  // Only the unfinished line can be overwritten by a progress frame. Bound that line too.
  private addLine(text: string): void {
    const cr = text.lastIndexOf('\r');
    if (cr >= 0) this.pendingLine = new BoundedText(this.bounded.limit);
    this.pendingLine.add(text.slice(cr + 1));
  }
  add(chunk: string): void {
    const raw = this.pendingAnsi + chunk;
    this.pendingAnsi = '';
    // Hold an incomplete ESC sequence at the tail of a chunk until the next chunk completes it.
    const lastEsc = raw.lastIndexOf('\x1b');
    let safe = raw;
    if (lastEsc >= 0 && lastEsc >= raw.length - 32) {
      const tail = raw.slice(lastEsc);
      if (!ANSI_ESCAPE.test(tail)) {
        safe = raw.slice(0, lastEsc);
        this.pendingAnsi = tail;
      }
      ANSI_ESCAPE.lastIndex = 0;
    }
    const stripped = safe.includes('\x1b') ? safe.replace(ANSI_ESCAPE, '') : safe;
    if (!stripped) return;
    // A trailing CR can be either a progress reset or the first byte of CRLF.
    let text = this.pendingCr ? '\r' + stripped : stripped;
    this.pendingCr = text.endsWith('\r');
    if (this.pendingCr) text = text.slice(0, -1);
    text = text.replace(/\r\n/g, '\n');
    const first = text.indexOf('\n');
    if (first < 0) return this.addLine(text);
    this.addLine(text.slice(0, first + 1));
    this.bounded.append(this.pendingLine);
    this.pendingLine = new BoundedText(this.bounded.limit);
    const last = text.lastIndexOf('\n');
    if (last > first) this.bounded.add(collapseProgress(text.slice(first + 1, last + 1)));
    this.addLine(text.slice(last + 1));
  }
  flush(): void {
    this.addLine((this.pendingCr ? '\r' : '') + this.pendingAnsi.replace(ANSI_ESCAPE, ''));
    this.bounded.append(this.pendingLine);
    this.pendingCr = false;
    this.pendingLine = new BoundedText(this.bounded.limit);
    this.pendingAnsi = '';
  }
  get truncated(): boolean { return this.bounded.truncated; }
  text(guidance?: string): string {
    this.flush();
    return this.bounded.text(guidance);
  }
}

export async function* lineChunks(stream: AsyncIterable<string>): AsyncGenerator<string> {
  let pending = '';
  for await (const chunk of stream) {
    const text = pending + chunk;
    pending = text.endsWith('\r') ? '\r' : '';
    yield pending ? text.slice(0, -1) : text;
  }
  if (pending) yield pending;
}

export function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}
