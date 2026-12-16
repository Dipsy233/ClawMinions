import type { JsonObject } from '../../core/types/index.js';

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
export function checkAbort(signal: AbortSignal): void { signal.throwIfAborted(); }
export const WAIT_HINT = 'If another minion is expected to create it, end this turn (reply without tool calls) and wait for its message instead of polling.';
/** ENOENT/EISDIR become actionable guidance; a wake spent re-reading a missing file or directory only burns model requests. */
export function notFound(error: unknown, input: string): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') throw new Error(`Not found: ${input}. ${WAIT_HINT}`);
  if (code === 'EISDIR') throw new Error(`Cannot read directory "${input}"; pass a file path or use ls.`);
  throw error;
}

/** Ergonomic workspace boundary only; shell is NOT an OS sandbox. */
export const RESERVED_DIRS = new Set(['.git', '.claw', '.clawminions']);
export const IGNORED_TREE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'target',
]);
export const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_SEARCH_CONCURRENCY = 16;
export const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
export const isReservedPart = (part: string): boolean => RESERVED_DIRS.has(process.platform === 'win32' ? part.toLowerCase() : part);
export const isTempArtifact = (name: string): boolean => (process.platform === 'win32' ? name.toLowerCase() : name).startsWith('.claw-tmp-');

/** Strip ANSI escape codes and collapse bare-CR progress-bar overwrites so noisy terminal output stays token-lean. */
export function cleanShellOutput(text: string): string {
  if (!text.includes('\x1b') && !text.includes('\r')) return text;
  const noAnsi = text.replace(ANSI_ESCAPE, '');
  if (!noAnsi.includes('\r')) return noAnsi;
  return noAnsi
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => {
      const lastCr = line.lastIndexOf('\r');
      return lastCr >= 0 ? line.slice(lastCr + 1) : line;
    })
    .join('\n');
}

/** Stream-safe line/chunk wrapper that strips ANSI codes and collapses progress-bar \r frames before BoundedText. */
export class CleanShellBuffer {
  private readonly bounded: BoundedText;
  private pendingLine = '';
  private pendingAnsi = '';
  constructor(limit: number) {
    this.bounded = new BoundedText(limit);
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
    const combined = this.pendingLine + stripped.replace(/\r\n/g, '\n');
    const nlIdx = combined.lastIndexOf('\n');
    if (nlIdx < 0) {
      // No newline yet: collapse bare \r frames in-place so a long progress bar never fills RAM/buffer.
      const lastCr = combined.lastIndexOf('\r');
      this.pendingLine = lastCr >= 0 ? combined.slice(lastCr + 1) : combined;
      return;
    }
    const completed = combined.slice(0, nlIdx + 1);
    this.pendingLine = combined.slice(nlIdx + 1);
    if (!completed.includes('\r')) {
      this.bounded.add(completed);
      return;
    }
    const cleaned = completed
      .split('\n')
      .map(line => {
        const lastCr = line.lastIndexOf('\r');
        return lastCr >= 0 ? line.slice(lastCr + 1) : line;
      })
      .join('\n');
    this.bounded.add(cleaned);
  }
  flush(): void {
    const tail = this.pendingLine + (this.pendingAnsi ? this.pendingAnsi.replace(ANSI_ESCAPE, '') : '');
    this.pendingLine = '';
    this.pendingAnsi = '';
    if (tail) {
      const lastCr = tail.lastIndexOf('\r');
      this.bounded.add(lastCr >= 0 ? tail.slice(lastCr + 1) : tail);
    }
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
