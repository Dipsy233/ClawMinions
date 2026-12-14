import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, createReadStream } from 'node:fs';
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { Capability, CapabilityContext, JsonObject } from '../../core/types/index.js';

/** Retains only head + tail, even when a command produces unbounded output. */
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

function textArg(args: JsonObject, key: string): string {
  if (typeof args[key] !== 'string') throw new Error(`${key} must be a string`);
  return args[key] as string;
}
function integer(value: unknown, fallback: number, key: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}
function checkAbort(signal: AbortSignal): void { signal.throwIfAborted(); }
const WAIT_HINT = 'If another minion is expected to create it, end this turn (reply without tool calls) and wait for its message instead of polling.';
/** ENOENT/EISDIR become actionable guidance; a wake spent re-reading a missing file or directory only burns model requests. */
function notFound(error: unknown, input: string): never {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') throw new Error(`Not found: ${input}. ${WAIT_HINT}`);
  if (code === 'EISDIR') throw new Error(`Cannot read directory "${input}"; pass a file path or use ls.`);
  throw error;
}

/** Ergonomic workspace boundary only; shell is NOT an OS sandbox. */
const RESERVED_DIRS = new Set(['.git', '.claw', '.clawminions']);
const IGNORED_TREE_DIRS = new Set([
  'node_modules', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', 'target',
]);
const MAX_SEARCH_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_CONCURRENCY = 16;
const ANSI_ESCAPE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const isReservedPart = (part: string): boolean => RESERVED_DIRS.has(process.platform === 'win32' ? part.toLowerCase() : part);
const isTempArtifact = (name: string): boolean => (process.platform === 'win32' ? name.toLowerCase() : name).startsWith('.claw-tmp-');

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
class CleanShellBuffer {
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

let atomicWriteSeq = 0;
/** Write via a sibling temp file + rename so concurrent readers never observe half-written files; preserves symlinks and Windows locks. */
async function atomicWriteUtf8(filePath: string, content: string, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  const existing = await lstat(filePath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    await writeFile(filePath, content, { encoding: 'utf8', signal });
    return;
  }
  const mode = existing?.isFile() ? (existing.mode & 0o777) : undefined;
  const tmp = path.join(path.dirname(filePath), `.claw-tmp-${process.pid}-${Date.now()}-${++atomicWriteSeq}`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', signal, ...(mode !== undefined ? { mode } : {}) });
    try {
      await rename(tmp, filePath);
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await rm(tmp, { force: true }).catch(() => {});
        await writeFile(filePath, content, { encoding: 'utf8', signal });
        return;
      }
      throw renameError;
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function localPath(workspace: string, input: string): Promise<string> {
  const root = await realpath(workspace);
  const target = path.resolve(root, input);
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`Path "${input}" is outside workspace; use a relative path inside the workspace (e.g. "file.md", not "/file.md")`);
  }
  if (relative.split(path.sep).some(isReservedPart)) throw new Error('Direct .git/.claw paths are not workspace artifacts');
  if (process.platform === 'win32' && relative.includes(':')) throw new Error('Alternate data stream paths are not supported');
  let current = target;
  for (;;) {
    try {
      const actual = await realpath(current);
      const rel = path.relative(root, actual);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.split(path.sep).some(isReservedPart)) throw new Error('Symlink resolves outside workspace or into .git/.claw');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  return target;
}

/** Serialize concurrent writes/edits to the same resolved path while keeping different files parallel. */
const mutationQueues = new Map<string, Promise<void>>();
async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const chained = previous.then(() => next);
  mutationQueues.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (mutationQueues.get(key) === chained) mutationQueues.delete(key);
  }
}

interface ResolvedShell {
  label: string;
  executable: string;
  args: string[];
  kind: 'bash' | 'powershell' | 'default';
}
let cachedShell: ResolvedShell | undefined;

function pathExists(filePath: string): boolean {
  try { accessSync(filePath, constants.F_OK); return true; } catch { return false; }
}

function resolveShell(): ResolvedShell {
  if (cachedShell) return cachedShell;
  if (process.platform !== 'win32') {
    cachedShell = { label: `${process.platform} / sh (POSIX)`, executable: '', args: [], kind: 'default' };
    return cachedShell;
  }
  // Prefer Git Bash on Windows: UTF-8 output, POSIX syntax (ls, ;, &&, multiline quotes) LLMs write naturally.
  const candidates = [
    process.env.ProgramFiles ? path.win32.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
    process.env['ProgramFiles(x86)'] ? path.win32.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (pathExists(candidate)) {
      cachedShell = { label: 'win32 / Git Bash (POSIX)', executable: candidate, args: ['-c'], kind: 'bash' };
      return cachedShell;
    }
  }
  try {
    const gitShell = path.win32.normalize(execFileSync('git', ['var', 'GIT_SHELL_PATH'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim());
    const suffix = path.win32.join('usr', 'bin', 'sh.exe');
    if (gitShell.toLowerCase().endsWith(`\\${suffix}`)) {
      const bash = path.win32.join(gitShell.slice(0, -suffix.length), 'bin', 'bash.exe');
      if (pathExists(bash)) {
        cachedShell = { label: 'win32 / Git Bash (POSIX)', executable: bash, args: ['-c'], kind: 'bash' };
        return cachedShell;
      }
    }
  } catch { /* git not available or older */ }
  for (const ps of ['pwsh.exe', 'powershell.exe']) {
    try {
      const found = execFileSync('where', [ps], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim().split(/\r?\n/)[0];
      if (found && pathExists(found)) {
        cachedShell = { label: `win32 / ${ps === 'pwsh.exe' ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell'}`, executable: found, args: ['-NoProfile', '-NonInteractive', '-Command'], kind: 'powershell' };
        return cachedShell;
      }
    } catch { /* try next */ }
  }
  cachedShell = { label: 'win32 / cmd.exe', executable: '', args: [], kind: 'default' };
  return cachedShell;
}

export function shellEnvironmentSummary(): string {
  return resolveShell().label;
}

/** Keep CRLF together when the stream splits a Windows line ending. */
async function* lineChunks(stream: AsyncIterable<string>): AsyncGenerator<string> {
  let pending = '';
  for await (const chunk of stream) {
    const text = pending + chunk;
    pending = text.endsWith('\r') ? '\r' : '';
    yield pending ? text.slice(0, -1) : text;
  }
  if (pending) yield pending;
}

function countLines(text: string): number {
  if (!text) return 0;
  let lines = 1;
  const end = text.endsWith('\n') ? text.length - 1 : text.length;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) lines++;
  return lines;
}

function findMatchLines(haystack: string, needle: string, maxLines = 5): { count: number; lines: number[] } {
  let count = 0;
  const lines: number[] = [];
  let line = 1;
  let scanFrom = 0;
  let pos = haystack.indexOf(needle, 0);
  while (pos >= 0) {
    count++;
    if (lines.length < maxLines) {
      for (let i = scanFrom; i < pos; i++) if (haystack.charCodeAt(i) === 10) line++;
      scanFrom = pos;
      lines.push(line);
    }
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return { count, lines };
}

export interface WorkspaceSliceRef {
  path: string;
  startLine?: number;
  endLine?: number;
}

interface TrackedFile {
  version: number;
  lastWriter: string;
  relPath: string;
  diskDigest?: string | null;
  seenBy: Map<string, number>;
  seenDigest: Map<string, string | null>;
}

interface ReadSliceRecord {
  startLine: number;
  endLine: number;
  actualEndLine: number;
  digest: string;
  truncated: boolean;
}

async function fingerprint(filePath: string, signal?: AbortSignal): Promise<{ digest: string | null; bytes?: Buffer }> {
  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) return { digest: null };
  if (info.size > 16 * 1024 * 1024) return { digest: `stat:${info.size}:${info.mtimeMs}` };
  const bytes = await readFile(filePath, signal ? { signal } : undefined).catch(() => null);
  if (!bytes) return { digest: null };
  return { digest: createHash('sha256').update(bytes).digest('hex'), bytes };
}

/** Compute a fast content digest (SHA-256 up to 16 MiB, stat fingerprint above, null when absent). */
export async function computeFileDigest(filePath: string, signal?: AbortSignal): Promise<string | null> {
  return (await fingerprint(filePath, signal)).digest;
}

/**
 * Lightweight per-run workspace tracker providing:
 * 1. Optimistic conflict detection (CAS): blocks silent clobbering when another minion, workspace.shell, or external editor modified a file after you last read it.
 * 2. Objective touched-file records per minion (including workspace.shell file creations/edits) for coordinator settlement & handoff summaries.
 * 3. Per-minion unchanged read-slice deduplication (Delta Read) so re-reading an untouched range does not re-inject bulky text into append-only history.
 */
export class WorkspaceTracker {
  private readonly files = new Map<string, TrackedFile>();
  private readonly touched = new Map<string, Set<string>>();
  private readonly seenSlices = new Map<string, ReadSliceRecord[]>();

  private key(resolvedPath: string): string {
    return process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
  }

  private sliceKey(minionId: string, resolvedPath: string): string {
    return `${minionId}\0${this.key(resolvedPath)}`;
  }

  getDiskDigest(resolvedPath: string): string | null | undefined {
    return this.files.get(this.key(resolvedPath))?.diskDigest;
  }

  recordReadSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    actualEndLine: number,
    digest: string | null,
    truncated: boolean,
  ): void {
    if (!digest) return;
    const sk = this.sliceKey(minionId, resolvedPath);
    const prev = this.seenSlices.get(sk)?.filter(s => s.digest === digest) ?? [];
    prev.push({ startLine, endLine, actualEndLine, digest, truncated });
    // Keep bounded per-file slice entries.
    this.seenSlices.set(sk, prev.slice(-8));
  }

  findUnchangedSlice(
    resolvedPath: string,
    minionId: string,
    startLine: number,
    endLine: number,
    currentDigest: string | null,
  ): { actualEndLine: number } | undefined {
    if (!currentDigest) return undefined;
    const records = this.seenSlices.get(this.sliceKey(minionId, resolvedPath));
    if (!records?.length) return undefined;
    for (const s of records) {
      if (s.digest === currentDigest && !s.truncated && s.startLine <= startLine && s.endLine >= endLine) {
        return { actualEndLine: s.actualEndLine };
      }
    }
    return undefined;
  }

  clearMinionReads(minionId: string): void {
    const prefix = `${minionId}\0`;
    for (const k of this.seenSlices.keys()) {
      if (k.startsWith(prefix)) this.seenSlices.delete(k);
    }
  }

  /** Clear version/conflict and read-slice state only for specific resolved paths (used by scoped org.restore). */
  resetPaths(resolvedPaths: string[]): void {
    const keys = new Set(resolvedPaths.map(p => this.key(p)));
    for (const k of keys) this.files.delete(k);
    for (const sk of this.seenSlices.keys()) {
      const sep = sk.indexOf('\0');
      if (sep >= 0 && keys.has(sk.slice(sep + 1))) this.seenSlices.delete(sk);
    }
  }

  recordRead(resolvedPath: string, minionId: string, diskDigest?: string | null): void {
    const k = this.key(resolvedPath);
    const entry = this.files.get(k);
    if (entry) {
      entry.seenBy.set(minionId, entry.version);
      if (diskDigest !== undefined) {
        entry.diskDigest = diskDigest;
        entry.seenDigest.set(minionId, diskDigest);
      }
    } else if (diskDigest !== undefined) {
      this.files.set(k, {
        version: 0,
        lastWriter: '',
        relPath: '',
        diskDigest,
        seenBy: new Map([[minionId, 0]]),
        seenDigest: new Map([[minionId, diskDigest]]),
      });
    }
  }

  assertFreshForWrite(
    resolvedPath: string,
    rawPath: string,
    minionId: string,
    onConflict?: (info: { path: string; lastWriter: string; expectedVersion: number; actualVersion: number }) => void,
    currentDiskDigest?: string | null,
  ): void {
    const entry = this.files.get(this.key(resolvedPath));
    if (!entry) return;
    if (entry.version > 0 && entry.lastWriter !== minionId) {
      const seen = entry.seenBy.get(minionId) ?? 0;
      if (seen < entry.version) {
        onConflict?.({
          path: entry.relPath || rawPath,
          lastWriter: entry.lastWriter,
          expectedVersion: seen,
          actualVersion: entry.version,
        });
        throw new Error(
          `Conflict: "${rawPath}" was modified by ${entry.lastWriter} since you last read it. Re-read it with read before editing or overwriting.`,
        );
      }
    }
    if (currentDiskDigest !== undefined && entry.seenDigest.has(minionId)) {
      const expectedDigest = entry.seenDigest.get(minionId);
      if (expectedDigest !== currentDiskDigest) {
        const writer = entry.lastWriter && entry.lastWriter !== minionId && entry.diskDigest === currentDiskDigest
          ? entry.lastWriter
          : 'shell or external process';
        const expectedVer = entry.seenBy.get(minionId) ?? entry.version;
        const actualVer = Math.max(entry.version, expectedVer + 1);
        onConflict?.({
          path: entry.relPath || rawPath,
          lastWriter: writer,
          expectedVersion: expectedVer,
          actualVersion: actualVer,
        });
        throw new Error(
          `Conflict: "${rawPath}" was modified by ${writer} since you last read it. Re-read it with read before editing or overwriting.`,
        );
      }
    }
  }

  recordWrite(resolvedPath: string, relPath: string, minionId: string, diskDigest?: string | null): void {
    const k = this.key(resolvedPath);
    const prev = this.files.get(k);
    const nextVersion = (prev?.version ?? 0) + 1;
    const seenBy = prev?.seenBy ?? new Map<string, number>();
    const seenDigest = prev?.seenDigest ?? new Map<string, string | null>();
    seenBy.set(minionId, nextVersion);
    if (diskDigest !== undefined) seenDigest.set(minionId, diskDigest);
    this.files.set(k, {
      version: nextVersion,
      lastWriter: minionId,
      relPath: relPath || prev?.relPath || '',
      ...(diskDigest !== undefined ? { diskDigest } : (prev?.diskDigest !== undefined ? { diskDigest: prev.diskDigest } : {})),
      seenBy,
      seenDigest,
    });
    if (relPath) {
      let set = this.touched.get(minionId);
      if (!set) { set = new Set<string>(); this.touched.set(minionId, set); }
      set.add(relPath);
    }
  }

  recordDelete(resolvedPath: string, relPath: string, minionId: string): void {
    const k = this.key(resolvedPath);
    const prev = this.files.get(k);
    if (!prev) return;
    const nextVersion = prev.version + 1;
    prev.seenBy.set(minionId, nextVersion);
    prev.seenDigest.set(minionId, null);
    this.files.set(k, {
      version: nextVersion,
      lastWriter: minionId,
      relPath: relPath || prev.relPath,
      diskDigest: null,
      seenBy: prev.seenBy,
      seenDigest: prev.seenDigest,
    });
  }

  /** Return sorted relative POSIX paths written/edited by a minion. */
  touchedFiles(minionId: string): string[] {
    const set = this.touched.get(minionId);
    return set ? [...set].sort() : [];
  }

  /** Return sorted union of relative POSIX paths written/edited across all minions. */
  allTouchedFiles(): string[] {
    const all = new Set<string>();
    for (const set of this.touched.values()) for (const p of set) all.add(p);
    return [...all].sort();
  }

  /** Seed historical per-minion file ownership from a persisted state.json snapshot on multi-turn resume. */
  hydrateTouched(snapshot?: unknown): void {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return;
    for (const [minionId, paths] of Object.entries(snapshot as Record<string, unknown>)) {
      if (!Array.isArray(paths)) continue;
      let set = this.touched.get(minionId);
      if (!set) { set = new Set<string>(); this.touched.set(minionId, set); }
      for (const p of paths) if (typeof p === 'string' && p.trim()) set.add(p);
    }
  }

  /** Clear version/writer state after a workspace snapshot restore so post-rollback edits do not hit stale conflicts. */
  resetConflicts(): void {
    this.files.clear();
    this.seenSlices.clear();
  }
}

export function matchesPathPattern(relPosixPath: string, rawPattern: string): boolean {
  return compilePathPattern(rawPattern)(relPosixPath.replace(/\\/g, '/').replace(/^\.\//, ''));
}

function compilePathPattern(rawPattern: string): (rel: string) => boolean {
  const pat = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!pat || pat === '.' || pat === '**') return () => true;
  const flags = process.platform === 'win32' ? 'i' : '';
  if (!pat.includes('*') && !pat.includes('?')) {
    const prefix = flags ? pat.toLowerCase() : pat;
    return rel => {
      const name = flags ? rel.toLowerCase() : rel;
      return name === prefix || name.startsWith(`${prefix}/`);
    };
  }
  const regexBody = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '__GLOBSTAR_MID__')
    .replace(/^\*\*\//, '__GLOBSTAR_LEAD__')
    .replace(/\/\*\*$/, '__GLOBSTAR_TAIL__')
    .replace(/\*\*/g, '__GLOBSTAR_ANY__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__GLOBSTAR_MID__/g, '(?:/.+)?/')
    .replace(/__GLOBSTAR_LEAD__/g, '(?:.+/)?')
    .replace(/__GLOBSTAR_TAIL__/g, '(?:/.*)?')
    .replace(/__GLOBSTAR_ANY__/g, '.*');
  const re = new RegExp(`^${regexBody}$`, flags);
  return rel => re.test(rel);
}

export function isPathAllowedByScope(relPosixPath: string, writablePaths: string[]): boolean {
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const raw of writablePaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      const neg = trimmed.slice(1).trim();
      if (neg) excludes.push(neg);
    } else {
      includes.push(trimmed);
    }
  }
  if (excludes.some(pat => matchesPathPattern(relPosixPath, pat))) return false;
  if (!includes.length) return true;
  return includes.some(pat => matchesPathPattern(relPosixPath, pat));
}

export async function snapshotProtectedDigests(
  workspace: string,
  patterns: string[],
  signal: AbortSignal,
): Promise<Record<string, string>> {
  const digests: Record<string, string> = {};
  if (!patterns.length) return digests;
  const root = await realpath(workspace);
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for await (const entry of await opendir(dir)) {
      checkAbort(signal);
      const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name) || entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_TREE_DIRS.has(comparableName)) await walk(full, rel);
      } else if (entry.isFile() && patterns.some(pat => matchesPathPattern(rel, pat))) {
        const buf = await readFile(full, { signal });
        digests[rel] = createHash('sha256').update(buf).digest('hex');
      }
    }
  };
  await walk(root, '');
  return digests;
}

const gitRootCache = new Map<string, string | null>();

async function execGitQuick(workspace: string, args: string[], signal?: AbortSignal, timeoutMs = 10_000): Promise<string | null> {
  if (signal?.aborted) return null;
  return new Promise(resolve => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
    const child = spawn('git', args, { cwd: workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    let settled = false;
    const finish = (val: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const onAbort = (): void => { child.kill('SIGKILL'); finish(null); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(null); }, timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length < 4 * 1024 * 1024) out += chunk;
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? out : null));
  });
}

async function resolveGitRoot(workspace: string, signal?: AbortSignal): Promise<string | null> {
  const root = await realpath(workspace).catch(() => path.resolve(workspace));
  const cached = gitRootCache.get(root);
  if (cached !== undefined) return cached;
  const top = await execGitQuick(root, ['rev-parse', '--show-toplevel'], signal, 3_000);
  if (!top?.trim()) {
    gitRootCache.set(root, null);
    return null;
  }
  const resolvedTop = await realpath(path.resolve(root, top.trim())).catch(() => null);
  const match = resolvedTop === root ? resolvedTop : null;
  gitRootCache.set(root, match);
  return match;
}

/**
 * Fast Git-backed dirty-path snapshot used by workspace.shell in Git repositories:
 * queries `git status --porcelain=v1 -z -uall` and stats ONLY dirty/untracked files instead of walking 5,000+ files.
 */
async function snapshotGitDirtyStats(
  workspace: string,
  signal: AbortSignal,
): Promise<Map<string, { full: string; size: number; mtimeMs: number } | null> | null> {
  const gitRoot = await resolveGitRoot(workspace, signal);
  if (!gitRoot) return null;
  const raw = await execGitQuick(gitRoot, ['status', '--porcelain=v1', '-z', '-uall'], signal);
  if (raw === null) return null;
  const entries = raw.split('\0');
  const relPaths = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const rec = entries[i]!;
    if (rec.length < 4) continue;
    const status = rec.slice(0, 2);
    const rel = rec.slice(3).replace(/\\/g, '/');
    if (rel && !rel.split('/').some(p => isReservedPart(p) || isTempArtifact(p))) {
      relPaths.add(rel);
    }
    // Renames/copies emit an extra NUL-terminated original path right after the new path.
    if (status.includes('R') || status.includes('C')) {
      const orig = entries[++i]?.replace(/\\/g, '/');
      if (orig && !orig.split('/').some(p => isReservedPart(p) || isTempArtifact(p))) {
        relPaths.add(orig);
      }
    }
  }
  const result = new Map<string, { full: string; size: number; mtimeMs: number } | null>();
  const pathList = [...relPaths];
  await Promise.all(pathList.map(async rel => {
    const full = path.join(gitRoot, rel);
    const info = await stat(full).catch(() => null);
    if (info?.isFile()) result.set(rel, { full, size: info.size, mtimeMs: info.mtimeMs });
    else result.set(rel, null);
  }));
  return result;
}

/**
 * Build a concise, domain-neutral workspace overview (up to depth 2, <=40 entries, <900 chars, ~20ms)
 * injected once on root's initial step so orchestrators see the repo structure immediately without a cold workspace.list turn.
 */
export async function buildWorkspaceOverview(workspace: string, signal?: AbortSignal): Promise<string | undefined> {
  const root = await realpath(workspace).catch(() => null);
  if (!root) return undefined;
  const entries: string[] = [];
  let total = 0;
  const maxShown = 40;
  const listDir = async (dir: string, prefix: string, depth: number): Promise<void> => {
    const items: Array<{ name: string; isDir: boolean }> = [];
    for await (const entry of await opendir(dir)) {
      if (signal?.aborted) return;
      const comparable = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (RESERVED_DIRS.has(comparable) || IGNORED_TREE_DIRS.has(comparable) || isTempArtifact(entry.name)) continue;
      items.push({ name: entry.name, isDir: entry.isDirectory() });
    }
    items.sort((a, b) => a.name.localeCompare(b.name));
    for (const item of items) {
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDir && depth < 2) {
        const before = entries.length;
        const beforeTotal = total;
        await listDir(path.join(dir, item.name), rel, depth + 1);
        // Empty directory: still list the directory itself.
        if (total === beforeTotal && entries.length === before) {
          total++;
          if (entries.length < maxShown) entries.push(`${rel}/`);
        }
      } else {
        total++;
        if (entries.length < maxShown) entries.push(item.isDir ? `${rel}/` : rel);
      }
    }
  };
  try {
    await listDir(root, '', 1);
  } catch {
    return undefined;
  }
  const more = total > entries.length ? ` (+${total - entries.length} more)` : '';
  const layout = entries.length ? entries.join(', ') + more : '(empty)';
  const parts = [`Workspace layout: ${layout}`];
  const gitRoot = await resolveGitRoot(root, signal);
  if (gitRoot) {
    const branch = (await execGitQuick(gitRoot, ['branch', '--show-current'], signal, 2_000))?.trim();
    if (branch) parts.push(`Git branch: ${branch}`);
  }
  return parts.join('\n').slice(0, 900);
}

/** Bounded workspace file stat snapshot used to attribute files created or modified inside workspace.shell. */
async function snapshotWorkspaceStats(
  workspace: string,
  signal: AbortSignal,
  maxFiles = 5000,
): Promise<{ files: Map<string, { full: string; size: number; mtimeMs: number }>; capped: boolean }> {
  const files = new Map<string, { full: string; size: number; mtimeMs: number }>();
  let capped = false;
  const root = await realpath(workspace);
  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (capped) return;
    for await (const entry of await opendir(dir)) {
      checkAbort(signal);
      const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
      if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name) || entry.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_TREE_DIRS.has(comparableName)) await walk(full, rel);
      } else if (entry.isFile()) {
        if (files.size >= maxFiles) { capped = true; return; }
        const info = await stat(full).catch(() => null);
        if (info?.isFile()) files.set(rel, { full, size: info.size, mtimeMs: info.mtimeMs });
      }
    }
  };
  await walk(root, '');
  return { files, capped };
}

export async function listWorkspaceRelativeFiles(workspace: string, signal: AbortSignal, maxFiles = 2000): Promise<string[]> {
  const snap = await snapshotWorkspaceStats(workspace, signal, maxFiles);
  return [...snap.files.keys()];
}

function assertWriteAllowed(ctx: CapabilityContext, relPosixPath: string): void {
  const scope = ctx.runtime?.get?.(ctx.minionId)?.writablePaths;
  if (scope?.length && !isPathAllowedByScope(relPosixPath, scope)) {
    ctx.emit?.({
      type: 'workspace.denied',
      minionId: ctx.minionId,
      data: { path: relPosixPath, writablePaths: [...scope] },
    });
    throw new Error(
      `Write scope violation: "${relPosixPath}" is outside your assigned writablePaths [${scope.join(', ')}]. Stay within your scope, coordinate with the peer owning that path, or ask your manager to expand writablePaths.`,
    );
  }
  const gate = ctx.runtime?.getGate?.();
  if (gate?.protectedPaths?.length && gate.protectedPaths.some(pat => matchesPathPattern(relPosixPath, pat))) {
    ctx.emit?.({
      type: 'workspace.denied',
      minionId: ctx.minionId,
      data: { path: relPosixPath, writablePaths: scope ? [...scope] : [], protectedPaths: [...gate.protectedPaths] },
    });
    throw new Error(
      `Protected path violation: "${relPosixPath}" is locked by acceptance gate protectedPaths [${gate.protectedPaths.join(', ')}] and must not be modified.`,
    );
  }
}

/** Read a bounded, 1-based line-numbered slice of a workspace file (used by workspace.read and org.spawn seedFiles). */
export async function readWorkspaceSlice(
  workspace: string,
  ref: WorkspaceSliceRef,
  options: { limit?: number; signal: AbortSignal },
): Promise<{ path: string; resolvedPath: string; startLine: number; endLine: number; content: string; truncated: boolean }> {
  checkAbort(options.signal);
  return renderSlice(await localPath(workspace, ref.path), ref, options);
}

// Decode the exact bytes hashed for CAS, without splitting UTF-8 characters or building a giant line array.
async function* decodeChunks(bytes: Buffer, signal: AbortSignal): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8');
  for (let i = 0; i < bytes.length; i += 65536) {
    checkAbort(signal);
    yield decoder.write(bytes.subarray(i, i + 65536));
  }
  yield decoder.end();
}

/** Resolve and fingerprint once. Callers can skip decoding altogether on an unchanged slice. */
export async function prepareTrackedRead(workspace: string, ref: WorkspaceSliceRef, signal: AbortSignal) {
  checkAbort(signal);
  const resolvedPath = await localPath(workspace, ref.path);
  const { digest, bytes } = await fingerprint(resolvedPath, signal);
  checkAbort(signal);
  return {
    resolvedPath, digest,
    read: (limit: number) => renderSlice(resolvedPath, ref, { limit, signal }, bytes),
  };
}

async function renderSlice(file: string, ref: WorkspaceSliceRef, options: { limit?: number; signal: AbortSignal }, bytes?: Buffer) {
  checkAbort(options.signal);
  const start = integer(ref.startLine, 1, 'startLine');
  const end = integer(ref.endLine, Number.MAX_SAFE_INTEGER, 'endLine');
  if (end < start) throw new Error('endLine must be >= startLine');
  const limit = integer(options.limit, 16000, 'limit');
  const output = new BoundedText(limit);
  let line = 1;
  let atLineStart = true;
  let lastEmitted = 0;
  const stream = bytes ? decodeChunks(bytes, options.signal) : createReadStream(file, { encoding: 'utf8', signal: options.signal });
  try {
    for await (const chunk of lineChunks(stream)) {
      const parts = chunk.split('\n');
      for (let i = 0; i < parts.length; i++) {
        const hasNewline = i < parts.length - 1;
        const segment = hasNewline ? parts[i]!.replace(/\r$/, '') : parts[i]!;
        if (!segment.length && !hasNewline) continue;
        if (line >= start && line <= end) {
          if (atLineStart) output.add(`${line}| `);
          lastEmitted = line;
          if (segment.length > 0) output.add(segment);
          if (hasNewline) output.add('\n');
        }
        atLineStart = hasNewline;
        if (hasNewline) line++;
      }
      if (line > end) break;
    }
  } catch (error) { notFound(error, ref.path); }
  const seenLines = atLineStart ? line - 1 : line;
  return {
    path: ref.path,
    resolvedPath: file,
    startLine: start,
    endLine: lastEmitted || Math.min(seenLines, end),
    content: output.text('Use startLine/endLine for a narrower range.'),
    truncated: output.truncated,
  };
}

function normalizeLineForFuzzy(line: string): string {
  return line
    .trimEnd()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function lineSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  return spans;
}

function findSpanIndex(spans: ReadonlyArray<{ start: number; end: number }>, offset: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.end < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function findClosestLines(normContent: string, normOld: string, limit = 3): Array<{ line: number; text: string }> {
  const anchor = normOld
    .split('\n')
    .map(l => normalizeLineForFuzzy(l).trim())
    .filter(l => l.length >= 4)
    .sort((a, b) => b.length - a.length)[0];
  if (!anchor) return [];
  const anchorLower = anchor.toLowerCase();
  const tokens = anchorLower.split(/[^a-z0-9_\u4e00-\u9fff]+/i).filter(t => t.length >= 2);
  const lines = normContent.split('\n');
  const scored: Array<{ line: number; text: string; score: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const norm = normalizeLineForFuzzy(raw).trim().toLowerCase();
    if (!norm) continue;
    let score = 0;
    if (norm === anchorLower) score = 100;
    else if (norm.includes(anchorLower) || anchorLower.includes(norm)) score = 80;
    else if (tokens.length) {
      let hits = 0;
      for (const tok of tokens) if (norm.includes(tok)) hits++;
      if (hits > 0) score = Math.round((hits / tokens.length) * 60);
    }
    if (score >= 30) scored.push({ line: i + 1, text: raw.trim().slice(0, 100), score });
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  return scored.slice(0, limit).map(({ line, text }) => ({ line, text }));
}

function applyTextEdit(
  current: string,
  old: string,
  replacement: string,
  replaceAll: boolean,
  prefix: string,
): { next: string; replacements: number } {
  if (!old) throw new Error(`${prefix}oldText must not be empty`);
  // Fast path: exact match on original bytes.
  const first = current.indexOf(old);
  if (first >= 0) {
    if (!replaceAll && current.indexOf(old, first + old.length) >= 0) {
      const info = findMatchLines(current, old);
      const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
      throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
    }
    const parts = current.split(old);
    const next = replaceAll ? parts.join(replacement) : current.slice(0, first) + replacement + current.slice(first + old.length);
    return { next, replacements: replaceAll ? parts.length - 1 : 1 };
  }
  // LF-normalized exact match (preserves original CRLF).
  const usesCrlf = current.includes('\r\n');
  const normContent = usesCrlf ? current.replace(/\r\n/g, '\n') : current;
  const normOld = old.replace(/\r\n/g, '\n');
  const normNew = replacement.replace(/\r\n/g, '\n');
  const normFirst = normContent.indexOf(normOld);
  if (normFirst >= 0) {
    if (!replaceAll && normContent.indexOf(normOld, normFirst + normOld.length) >= 0) {
      const info = findMatchLines(normContent, normOld);
      const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
      throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
    }
    const parts = normContent.split(normOld);
    const edited = replaceAll ? parts.join(normNew) : normContent.slice(0, normFirst) + normNew + normContent.slice(normFirst + normOld.length);
    return { next: usesCrlf ? edited.replace(/\n/g, '\r\n') : edited, replacements: replaceAll ? parts.length - 1 : 1 };
  }
  // Safe fuzzy fallback: trailing whitespace + smart quotes + Unicode dashes/spaces, modifying only matched lines.
  const origLines = normContent.split('\n');
  const fuzzyContent = origLines.map(normalizeLineForFuzzy).join('\n');
  const fuzzyOld = normOld.split('\n').map(normalizeLineForFuzzy).join('\n');
  const fuzzyFirst = fuzzyOld ? fuzzyContent.indexOf(fuzzyOld) : -1;
  if (fuzzyFirst >= 0) {
    const matches: Array<{ start: number; end: number }> = [];
    let pos = fuzzyFirst;
    while (pos >= 0) {
      matches.push({ start: pos, end: pos + fuzzyOld.length });
      if (!replaceAll && matches.length > 1) {
        const info = findMatchLines(fuzzyContent, fuzzyOld);
        const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
        throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
      }
      pos = fuzzyContent.indexOf(fuzzyOld, pos + fuzzyOld.length);
    }
    const origSpans = lineSpans(normContent);
    const fuzzySpans = lineSpans(fuzzyContent);
    const groups: Array<{ sIdx: number; eIdx: number; hits: Array<{ start: number; end: number }> }> = [];
    for (const hit of matches) {
      const sIdx = findSpanIndex(fuzzySpans, hit.start);
      const eIdx = findSpanIndex(fuzzySpans, hit.end);
      const prev = groups[groups.length - 1];
      if (prev && sIdx <= prev.eIdx) {
        prev.eIdx = Math.max(prev.eIdx, eIdx);
        prev.hits.push(hit);
      } else {
        groups.push({ sIdx, eIdx, hits: [hit] });
      }
    }
    let edited = normContent;
    for (let g = groups.length - 1; g >= 0; g--) {
      const group = groups[g]!;
      const fStart = fuzzySpans[group.sIdx]!.start;
      const fEnd = fuzzySpans[group.eIdx]!.end;
      let block = fuzzyContent.slice(fStart, fEnd);
      for (let h = group.hits.length - 1; h >= 0; h--) {
        const hit = group.hits[h]!;
        block = block.slice(0, hit.start - fStart) + normNew + block.slice(hit.end - fStart);
      }
      const oStart = origSpans[group.sIdx]!.start;
      const oEnd = origSpans[group.eIdx]!.end;
      edited = edited.slice(0, oStart) + block + edited.slice(oEnd);
    }
    return { next: usesCrlf ? edited.replace(/\n/g, '\r\n') : edited, replacements: matches.length };
  }
  // Actionable failure diagnostics: detect pasted "N| " prefixes from read, or suggest closest lines.
  if (/^\s*\d+\|\s/m.test(normOld)) {
    const stripped = normOld.split('\n').map(l => l.replace(/^\s*\d+\| ?/, '')).map(normalizeLineForFuzzy).join('\n');
    if (stripped && fuzzyContent.includes(stripped)) {
      throw new Error(`${prefix}oldText not found because it includes "N| " line-number prefixes from read; pass raw file text without line numbers.`);
    }
  }
  const closest = findClosestLines(normContent, normOld);
  if (closest.length) {
    const hint = closest.map(c => `${c.line}: ${JSON.stringify(c.text)}`).join('; ');
    throw new Error(`${prefix}oldText not found. Closest lines: ${hint}. Use read around those lines or line-range edit.`);
  }
  throw new Error(`${prefix}oldText not found; read the local range first`);
}

export function createWorkspaceCapabilities(options: { maxOutputChars?: number; commandTimeoutMs?: number; tracker?: WorkspaceTracker } = {}): Capability[] {
  const limit = integer(options.maxOutputChars, 16000, 'maxOutputChars');
  const timeout = integer(options.commandTimeoutMs, 120000, 'commandTimeoutMs');
  const tracker = options.tracker ?? new WorkspaceTracker();
  const shellLabel = resolveShell().label;
  const make = (
    name: string,
    legacySuffix: string,
    description: string,
    properties: JsonObject,
    required: string[],
    execute: Capability['execute'],
    readOnly?: boolean,
  ): Capability => ({
    name,
    aliases: [`workspace.${legacySuffix}`, `workspace__${legacySuffix}`, `workspace_${legacySuffix}`],
    description,
    parameters: { type: 'object', properties, required, additionalProperties: false },
    ...(readOnly ? { readOnly: true } : {}),
    execute,
  });
  const string = { type: 'string' };
  const positive = { type: 'integer', minimum: 1 };
  const relPosix = async (workspace: string, file: string): Promise<string> =>
    path.relative(await realpath(workspace), file).split(path.sep).join('/');
  return [
    make('read', 'read', 'Read UTF-8 file lines ("N| text"), optionally bounded by 1-based startLine/endLine. Unchanged repeated reads return a compact notice unless force:true.', {
      path: string,
      startLine: { ...positive, description: '1-based start line (inclusive).' },
      endLine: { ...positive, description: '1-based end line (inclusive).' },
      force: { type: 'boolean', description: 'Return full lines even if unchanged since your earlier read.' },
    }, ['path'], async (args, ctx) => {
      const rawPath = textArg(args, 'path');
      const start = integer(args.startLine, 1, 'startLine');
      const end = integer(args.endLine === 0 ? undefined : args.endLine, Number.MAX_SAFE_INTEGER, 'endLine');
      if (end < start) throw new Error('endLine must be >= startLine');
      const prepared = await prepareTrackedRead(ctx.workspace, { path: rawPath, startLine: start, endLine: end }, ctx.signal);
      const { resolvedPath: resolvedFile, digest: currentDigest } = prepared;
      if (args.force !== true) {
        const cached = tracker.findUnchangedSlice(resolvedFile, ctx.minionId, start, end, currentDigest);
        if (cached) {
          tracker.recordRead(resolvedFile, ctx.minionId, currentDigest);
          return {
            path: rawPath,
            startLine: start,
            endLine: Math.min(end, cached.actualEndLine),
            content: '[Unchanged since your earlier read; pass force:true to re-read full text.]',
            truncated: false,
            unchanged: true,
          };
        }
      }
      const slice = await prepared.read(limit);
      const digest = currentDigest;
      tracker.recordRead(slice.resolvedPath, ctx.minionId, digest);
      tracker.recordReadSlice(slice.resolvedPath, ctx.minionId, start, end, slice.endLine, digest, slice.truncated);
      const { resolvedPath: _resolved, ...result } = slice;
      return result;
    }, true),
    make('write', 'write', 'Write UTF-8 file at a relative workspace path (creates parent dirs, replaces content).', { path: string, content: string }, ['path', 'content'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const rawPath = textArg(args, 'path');
      const file = await localPath(ctx.workspace, rawPath);
      const content = textArg(args, 'content');
      const rel = await relPosix(ctx.workspace, file);
      assertWriteAllowed(ctx, rel);
      return withFileMutationQueue(file, async () => {
        const currentDigest = await computeFileDigest(file, ctx.signal);
        tracker.assertFreshForWrite(file, rawPath, ctx.minionId, info => {
          ctx.emit?.({ type: 'workspace.conflict', minionId: ctx.minionId, data: info });
        }, currentDigest);
        await mkdir(path.dirname(file), { recursive: true });
        await atomicWriteUtf8(file, content, ctx.signal);
        const nextDigest = createHash('sha256').update(content, 'utf8').digest('hex');
        tracker.recordWrite(file, rel, ctx.minionId, nextDigest);
        return { written: true, bytes: Buffer.byteLength(content), lines: countLines(content) };
      });
    }),
    make('edit', 'edit', 'Edit a UTF-8 file by line range ({startLine, endLine?, newText} using 1-based line numbers from read), exact text ({oldText, newText, replaceAll?}), or atomic {edits:[...]}.', {
      path: string,
      oldText: string,
      newText: string,
      replaceAll: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
      startLine: { ...positive, description: '1-based start line (inclusive) for line-range edit without repeating oldText.' },
      endLine: { type: 'integer', minimum: 0, description: '1-based end line (inclusive, defaults to startLine; set startLine-1 to insert before startLine).' },
      edits: {
        type: 'array',
        description: 'Atomic sequence of {oldText, newText, replaceAll?} or {startLine, endLine?, newText} edits.',
        items: {
          type: 'object',
          properties: {
            oldText: string,
            newText: string,
            replaceAll: { type: 'boolean' },
            startLine: positive,
            endLine: { type: 'integer', minimum: 0 },
          },
          required: ['newText'],
          additionalProperties: false,
        },
      },
    }, ['path'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const rawPath = textArg(args, 'path');
      const file = await localPath(ctx.workspace, rawPath);
      type EditOp =
        | { kind: 'text'; oldText: string; newText: string; replaceAll: boolean }
        | { kind: 'lines'; startLine: number; endLine: number; newText: string };
      const parseOp = (entry: JsonObject, prefix: string): EditOp => {
        const newText = textArg(entry, 'newText');
        const rawOld = entry.oldText === null ? undefined : entry.oldText;
        const rawStart = entry.startLine === null || entry.startLine === 0 ? undefined : entry.startLine;
        const rawEnd = entry.endLine === null ? undefined : entry.endLine;
        const hasNonEmptyOld = typeof rawOld === 'string' && rawOld.length > 0;
        const hasLine = rawStart !== undefined;
        // Strict-schema gateways/models may fill unused optional properties with empty/minimum placeholders
        // (e.g. oldText:"", or startLine:1 + endLine:0/1 alongside a real oldText). Ignore those placeholders.
        const isLinePlaceholder = hasNonEmptyOld && rawStart === 1 && (rawEnd === 0 || rawEnd === 1);
        const effectiveLine = hasLine && !isLinePlaceholder;
        const effectiveOld = rawOld !== undefined && !(effectiveLine && rawOld === '');
        if (effectiveOld && effectiveLine) throw new Error(`${prefix}specify either oldText or startLine/endLine, not both`);
        if (effectiveLine) {
          const startLine = integer(rawStart, 1, `${prefix}startLine`);
          const endLine = rawEnd === undefined
            ? startLine
            : (typeof rawEnd === 'number' && Number.isSafeInteger(rawEnd) && rawEnd >= 0
                ? rawEnd
                : (() => { throw new Error(`${prefix}endLine must be a nonnegative integer`); })());
          if (endLine < startLine - 1) throw new Error(`${prefix}endLine must be >= startLine - 1`);
          return { kind: 'lines', startLine, endLine, newText };
        }
        return { kind: 'text', oldText: textArg({ oldText: rawOld }, 'oldText'), newText, replaceAll: entry.replaceAll === true };
      };
      const ops: EditOp[] = [];
      let rawEdits: unknown = args.edits === null ? undefined : args.edits;
      // Coerce models that stringify edits[] or pass a single edit object instead of a 1-element array.
      if (typeof rawEdits === 'string') {
        try {
          const parsed = JSON.parse(rawEdits);
          if (Array.isArray(parsed) || (parsed && typeof parsed === 'object')) rawEdits = parsed;
        } catch { /* let validation report error */ }
      }
      if (rawEdits && typeof rawEdits === 'object' && !Array.isArray(rawEdits)) {
        rawEdits = [rawEdits];
      }
      const hasTopLevelEdit = (typeof args.oldText === 'string' && args.oldText.length > 0)
        || (typeof args.startLine === 'number' && args.startLine >= 1 && typeof args.newText === 'string'
          && !(args.startLine === 1 && args.endLine === 0 && args.newText === ''));
      if (rawEdits !== undefined && !(Array.isArray(rawEdits) && rawEdits.length === 0 && hasTopLevelEdit)) {
        if (!Array.isArray(rawEdits) || rawEdits.length === 0) throw new Error('edits must be a nonempty array');
        for (let idx = 0; idx < rawEdits.length; idx++) {
          const item = rawEdits[idx];
          if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Each edit must be an object');
          ops.push(parseOp(item as JsonObject, rawEdits.length > 1 ? `edits[${idx}]: ` : ''));
        }
      } else {
        ops.push(parseOp(args, ''));
      }
      const rel = await relPosix(ctx.workspace, file);
      assertWriteAllowed(ctx, rel);
      return withFileMutationQueue(file, async () => {
        const currentDigest = await computeFileDigest(file, ctx.signal);
        tracker.assertFreshForWrite(file, rawPath, ctx.minionId, info => {
          ctx.emit?.({ type: 'workspace.conflict', minionId: ctx.minionId, data: info });
        }, currentDigest);
        if ((await stat(file).catch(error => notFound(error, rawPath))).size > 16 * 1024 * 1024) {
          throw new Error('File too large for exact edit (16 MiB limit); use a targeted shell script');
        }
        let current = await readFile(file, { encoding: 'utf8', signal: ctx.signal });
        let totalReplacements = 0;
        const batch = ops.length > 1;
        const applyLineOp = (src: string, startLine: number, endLine: number, newText: string, prefix: string): string => {
          const usesCrlf = src.includes('\r\n');
          const norm = usesCrlf ? src.replace(/\r\n/g, '\n') : src;
          const hadTrailingNl = norm.endsWith('\n');
          const lines = norm === '' ? [] : (hadTrailingNl ? norm.slice(0, -1) : norm).split('\n');
          if (startLine > lines.length + 1) {
            throw new Error(`${prefix}startLine ${startLine} is past end of file (${lines.length} lines)`);
          }
          if (endLine > lines.length) {
            throw new Error(`${prefix}endLine ${endLine} is past end of file (${lines.length} lines)`);
          }
          const normNew = newText.replace(/\r\n/g, '\n');
          const replacementLines = normNew === ''
            ? []
            : (normNew.endsWith('\n') ? normNew.slice(0, -1) : normNew).split('\n');
          lines.splice(startLine - 1, endLine - startLine + 1, ...replacementLines);
          const trailingNl = lines.length > 0 && (hadTrailingNl || normNew.endsWith('\n'));
          const joined = lines.length === 0 ? '' : `${lines.join('\n')}${trailingNl ? '\n' : ''}`;
          return usesCrlf ? joined.replace(/\n/g, '\r\n') : joined;
        };
        // For pure line-range batches, validate non-overlap against original line numbers and apply bottom-to-top
        // so models can quote original read line numbers without manual offset arithmetic.
        const allLineOps = batch && ops.every((op): op is Extract<EditOp, { kind: 'lines' }> => op.kind === 'lines');
        if (allLineOps) {
          const indexed = ops.map((op, idx) => ({ op: op as Extract<EditOp, { kind: 'lines' }>, idx }));
          const asc = [...indexed].sort((a, b) => a.op.startLine - b.op.startLine || a.op.endLine - b.op.endLine);
          for (let k = 1; k < asc.length; k++) {
            const prev = asc[k - 1]!;
            const cur = asc[k]!;
            const prevEnd = Math.max(prev.op.startLine, prev.op.endLine);
            if (prev.op.endLine >= prev.op.startLine && cur.op.startLine <= prevEnd) {
              throw new Error(`edits[${cur.idx}]: line range ${cur.op.startLine}-${cur.op.endLine} overlaps edits[${prev.idx}] (${prev.op.startLine}-${prev.op.endLine})`);
            }
          }
          for (let k = asc.length - 1; k >= 0; k--) {
            const { op, idx } = asc[k]!;
            current = applyLineOp(current, op.startLine, op.endLine, op.newText, `edits[${idx}]: `);
            totalReplacements++;
          }
        } else {
          for (let idx = 0; idx < ops.length; idx++) {
            const op = ops[idx]!;
            const prefix = batch ? `edits[${idx}]: ` : '';
            if (op.kind === 'lines') {
              current = applyLineOp(current, op.startLine, op.endLine, op.newText, prefix);
              totalReplacements++;
              continue;
            }
            const applied = applyTextEdit(current, op.oldText, op.newText, op.replaceAll, prefix);
            current = applied.next;
            totalReplacements += applied.replacements;
          }
        }
        await atomicWriteUtf8(file, current, ctx.signal);
        const nextDigest = createHash('sha256').update(current, 'utf8').digest('hex');
        tracker.recordWrite(file, rel, ctx.minionId, nextDigest);
        return { edited: true, replacements: totalReplacements, lines: countLines(current) };
      });
    }),
    make('ls', 'list', 'List workspace directory entries (skips .git/.claw and standard build/cache dirs).', { path: string, recursive: { type: 'boolean' } }, [], async (args, ctx) => {
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
      const root = await localPath(ctx.workspace, rawPath);
      const output = new BoundedText(limit);
      let count = 0;
      const walk = async (directory: string, prefix: string): Promise<void> => {
        for await (const entry of await opendir(directory)) {
          checkAbort(ctx.signal);
          const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name)) continue;
          const name = prefix + entry.name;
          output.add(`${name}${entry.isDirectory() ? '/' : entry.isSymbolicLink() ? ' [symlink]' : ''}\n`);
          count++;
          if (args.recursive === true && entry.isDirectory() && !IGNORED_TREE_DIRS.has(comparableName)) {
            await walk(path.join(directory, entry.name), `${name}/`);
          }
        }
      };
      await walk(root, '').catch(error => notFound(error, rawPath));
      const entries = output.text('List a narrower path or disable recursive traversal.');
      return { entries, count, truncated: output.truncated };
    }, true),
    make('search', 'search', 'Search UTF-8 workspace files (literal or regex; optional path/glob filter). Returns "path:line: text".', {
      pattern: string,
      path: string,
      glob: { type: 'string', description: 'Optional file path glob filter (e.g. "*.ts" or "src/**/*.md").' },
      regex: { type: 'boolean' },
      caseSensitive: { type: 'boolean' },
      maxMatches: positive,
    }, ['pattern'], async (args, ctx) => {
      checkAbort(ctx.signal);
      const pattern = textArg(args, 'pattern');
      if (!pattern) throw new Error('pattern must not be empty');
      const rawPath = typeof args.path === 'string' && args.path.trim() ? args.path : '.';
      let globFilter: string | undefined;
      if (args.glob !== undefined && args.glob !== null) {
        const rawGlob = textArg(args, 'glob').trim().replace(/\\/g, '/');
        if (rawGlob) globFilter = rawGlob.includes('/') ? rawGlob : `**/${rawGlob}`;
      }
      const root = await localPath(ctx.workspace, rawPath);
      const workspaceRoot = await realpath(ctx.workspace);
      const maxMatches = integer(args.maxMatches === 0 ? undefined : args.maxMatches, 100, 'maxMatches');
      const caseSensitive = args.caseSensitive === true;
      let matcher: (line: string) => boolean;
      if (args.regex === true) {
        let re: RegExp;
        try { re = new RegExp(pattern, caseSensitive ? '' : 'i'); }
        catch (error) { throw new Error(`Invalid regex pattern: ${(error as Error).message}`); }
        matcher = (line: string) => re.test(line);
      } else {
        const needle = caseSensitive ? pattern : pattern.toLowerCase();
        matcher = (line: string) => (caseSensitive ? line : line.toLowerCase()).includes(needle);
      }
      const output = new BoundedText(limit);
      let count = 0;
      let limitHit = false;
      const scanFileLines = async (filePath: string, rel: string): Promise<string[]> => {
        checkAbort(ctx.signal);
        const info = await stat(filePath).catch(() => null);
        if (!info || !info.isFile() || info.size > MAX_SEARCH_FILE_BYTES) return [];
        const buf = await readFile(filePath, { signal: ctx.signal }).catch(() => null);
        checkAbort(ctx.signal);
        if (!buf || buf.subarray(0, 4096).includes(0)) return [];
        const body = buf.toString('utf8');
        if (args.regex !== true && !matcher(body)) return [];
        const lines = body.split('\n');
        const hits: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          const text = lines[i]!.replace(/\r$/, '');
          if (!matcher(text)) continue;
          const clipped = text.length > 300 ? `${text.slice(0, 300)}…` : text;
          hits.push(`${rel}:${i + 1}: ${clipped}\n`);
          if (hits.length >= maxMatches - count) break;
        }
        return hits;
      };
      const matchesGlob = globFilter && compilePathPattern(globFilter);
      const pending: Array<{ full: string; rel: string }> = [];
      const flush = async (): Promise<void> => {
        if (!pending.length) return;
        checkAbort(ctx.signal);
        const batch = await Promise.all(pending.map(({ full, rel }) => scanFileLines(full, rel)));
        pending.length = 0;
        // Commit in traversal order regardless of read completion order.
        for (const hits of batch) {
          for (const line of hits) {
            output.add(line);
            if (++count >= maxMatches) { limitHit = true; return; }
          }
        }
      };
      const walk = async (directory: string): Promise<void> => {
        const subdirs: string[] = [];
        for await (const entry of await opendir(directory)) {
          checkAbort(ctx.signal);
          const comparableName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
          if (RESERVED_DIRS.has(comparableName) || isTempArtifact(entry.name) || entry.isSymbolicLink()) continue;
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) {
            if (!IGNORED_TREE_DIRS.has(comparableName)) subdirs.push(full);
          } else if (entry.isFile()) {
            const rel = path.relative(workspaceRoot, full).split(path.sep).join('/');
            if (matchesGlob && !matchesGlob(rel)) continue;
            pending.push({ full, rel });
            if (pending.length >= MAX_SEARCH_CONCURRENCY) await flush();
            if (limitHit) return;
          }
        }
        // Check this directory before descending; batch small sibling leaves together.
        if (subdirs.length) await flush();
        for (const sub of subdirs) {
          if (limitHit) return;
          await walk(sub);
        }
      };
      const targetInfo = await stat(root).catch(error => notFound(error, rawPath));
      if (targetInfo.isFile()) {
        const rel = path.relative(workspaceRoot, root).split(path.sep).join('/');
        if (!matchesGlob || matchesGlob(rel)) pending.push({ full: root, rel });
      } else if (targetInfo.isDirectory()) {
        await walk(root);
      }
      await flush();
      checkAbort(ctx.signal);
      return {
        matches: output.text('Narrow path or pattern to see fewer matches.'),
        count,
        truncated: output.truncated || limitHit,
      };
    }, true),
    make('shell', 'shell', `Run shell command in workspace (${shellLabel}).`, { command: string, timeoutMs: positive }, ['command'], async (args, ctx) => {
      const cmd = textArg(args, 'command');
      const effTimeout = integer(args.timeoutMs === 0 ? undefined : args.timeoutMs, timeout, 'timeoutMs');
      // Fast path in Git repos: query `git status --porcelain` and stat only dirty/untracked files instead of walking 5,000+ files twice.
      const beforeGit = await snapshotGitDirtyStats(ctx.workspace, ctx.signal).catch(() => null);
      const beforeSnap = beforeGit ? null : await snapshotWorkspaceStats(ctx.workspace, ctx.signal).catch(() => null);
      const res = await runShell(cmd, ctx, effTimeout, limit);
      if (!res.aborted && !ctx.signal.aborted) {
        if (beforeGit) {
          const afterGit = await snapshotGitDirtyStats(ctx.workspace, ctx.signal).catch(() => null);
          if (afterGit) {
            for (const [rel, cur] of afterGit) {
              const prev = beforeGit.get(rel);
              if (cur === null) {
                if (prev) tracker.recordDelete(prev.full, rel, ctx.minionId);
                else {
                  const full = path.join(await realpath(ctx.workspace), rel);
                  tracker.recordDelete(full, rel, ctx.minionId);
                }
                continue;
              }
              if (!prev || prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
                const newDigest = await computeFileDigest(cur.full).catch(() => null);
                const knownDigest = tracker.getDiskDigest(cur.full);
                if (!prev || knownDigest === undefined || knownDigest !== newDigest) {
                  tracker.recordWrite(cur.full, rel, ctx.minionId, newDigest);
                }
              }
            }
            for (const [rel, prev] of beforeGit) {
              if (!afterGit.has(rel) && prev) {
                const curInfo = await stat(prev.full).catch(() => null);
                if (!curInfo?.isFile()) {
                  tracker.recordDelete(prev.full, rel, ctx.minionId);
                } else if (curInfo.size !== prev.size || curInfo.mtimeMs !== prev.mtimeMs) {
                  const newDigest = await computeFileDigest(prev.full).catch(() => null);
                  tracker.recordWrite(prev.full, rel, ctx.minionId, newDigest);
                }
              }
            }
          }
        } else if (beforeSnap && !beforeSnap.capped) {
          const afterSnap = await snapshotWorkspaceStats(ctx.workspace, ctx.signal).catch(() => null);
          if (afterSnap && !afterSnap.capped) {
            for (const [rel, cur] of afterSnap.files) {
              const prev = beforeSnap.files.get(rel);
              if (!prev || prev.size !== cur.size || prev.mtimeMs !== cur.mtimeMs) {
                const newDigest = await computeFileDigest(cur.full).catch(() => null);
                const knownDigest = tracker.getDiskDigest(cur.full);
                if (!prev || knownDigest === undefined || knownDigest !== newDigest) {
                  tracker.recordWrite(cur.full, rel, ctx.minionId, newDigest);
                }
              }
            }
            for (const [rel, prev] of beforeSnap.files) {
              if (!afterSnap.files.has(rel)) {
                tracker.recordDelete(prev.full, rel, ctx.minionId);
              }
            }
          }
        }
      }
      return res;
    }),
  ];
}

export interface ShellRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export async function runShell(command: string, ctx: CapabilityContext, timeoutMs = 60_000, limit = 16_000): Promise<ShellRunResult> {
  checkAbort(ctx.signal);
  const resolved = resolveShell();
  return new Promise((resolve, reject) => {
    let child;
    if (resolved.kind === 'bash') {
      child = spawn(resolved.executable, [...resolved.args, command], {
        cwd: ctx.workspace, windowsHide: true,
        env: { ...process.env, MSYS_NO_PATHCONV: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else if (resolved.kind === 'powershell') {
      const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;\n${command}`;
      child = spawn(resolved.executable, [...resolved.args, script], {
        cwd: ctx.workspace, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(command, {
        cwd: ctx.workspace, shell: true, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const stdout = new CleanShellBuffer(limit);
    const stderr = new CleanShellBuffer(limit);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let stopping = false;
    let fallback: NodeJS.Timeout | undefined;
    const kill = (): void => {
      if (settled || stopping) return;
      stopping = true;
      if (process.platform === 'win32' && child.pid) {
        const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        killer.on('error', () => child.kill('SIGKILL'));
      } else if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      fallback = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null); }, 2000);
      fallback.unref();
    };
    const abort = (): void => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const cleanup = (): void => { clearTimeout(timer); if (fallback) clearTimeout(fallback); ctx.signal.removeEventListener('abort', abort); };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true; cleanup();
      resolve({ exitCode: code, timedOut, aborted, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated });
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => stdout.add(chunk));
    child.stderr.on('data', (chunk: string) => stderr.add(chunk));
    child.on('error', (error) => { if (!settled) { settled = true; cleanup(); reject(error); } });
    child.on('close', finish);
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (ctx.signal.aborted) abort();
  });
}
