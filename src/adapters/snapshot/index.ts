import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, opendir, readFile, readlink, realpath, rename, rmdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SnapshotAdapter } from '../../core/types/index.js';

interface Entry {
  path: string;
  kind: 'file' | 'symlink' | 'directory';
  mode: number;
  backup?: string;
  blob?: string;
  target?: string;
  hash?: string;
}
interface Manifest {
  version: 1;
  id: string;
  label?: string;
  kind: 'git-shadow' | 'backup';
  tree?: string;
  entries: Entry[];
}

export interface SnapshotAdapterOptions {
  /** Max snapshot directories kept in .claw/snapshots before oldest are pruned. Default 20; 0 disables auto-GC. */
  maxSnapshots?: number;
  /** Additional path segment names excluded from capture, diff, and restore. */
  exclude?: string[];
}

const DEFAULT_EXCLUDED_DIRS = [
  '.git', '.claw', '.clawminions', 'node_modules', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
];
const idPattern = /^snapshot-[a-f0-9-]+$/;
const oidPattern = /^[a-f0-9]{40,64}$/;
const MAX_GIT_STDOUT_CHARS = 16 * 1024 * 1024;
const HASH_CONCURRENCY = 16;
let restoreTmpSeq = 0;

async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length <= 1) {
    for (const item of items) await fn(item);
    return;
  }
  let idx = 0;
  const worker = async (): Promise<void> => {
    while (idx < items.length) {
      const current = idx++;
      await fn(items[current]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
}

function normalizeSegment(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

function makeExcludeMatcher(extra?: string[]): (name: string) => boolean {
  const dirs = new Set(DEFAULT_EXCLUDED_DIRS.map(normalizeSegment));
  for (const item of extra ?? []) {
    const trimmed = item.trim();
    if (trimmed) dirs.add(normalizeSegment(trimmed));
  }
  return (name: string): boolean => {
    const comparable = normalizeSegment(name);
    return (
      dirs.has(comparable)
      || comparable.startsWith('.claw-tmp-')
      || (comparable.startsWith('.env') && comparable !== '.env.example')
      || /\.(pem|key|log|tsbuildinfo)$/.test(comparable)
      || comparable === 'claw.config.local.json'
    );
  };
}

function safeRelative(name: string, isExcluded: (seg: string) => boolean): string {
  const parts = name.split('/');
  if (
    !name
    || name.includes('\\')
    || /[\r\n\0]/.test(name)
    || (process.platform === 'win32' && /[:]/.test(name))
    || path.posix.isAbsolute(name)
    || parts.some(part => !part || part === '..' || part === '.' || isExcluded(part))
  ) {
    throw new Error(`Unsafe snapshot path: ${name}`);
  }
  return name;
}

async function hashFile(file: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, signal ? { signal } : undefined)) hash.update(chunk);
  return hash.digest('hex');
}

async function walk(root: string, isExcluded: (seg: string) => boolean, signal?: AbortSignal): Promise<Entry[]> {
  const entries: Entry[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for await (const item of await opendir(dir)) {
      signal?.throwIfAborted();
      if (isExcluded(item.name)) continue;
      const relative = prefix + item.name;
      safeRelative(relative, isExcluded);
      const full = path.join(dir, item.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) entries.push({ path: relative, kind: 'symlink', mode: info.mode, target: await readlink(full) });
      else if (info.isDirectory()) { entries.push({ path: relative, kind: 'directory', mode: info.mode }); await visit(full, `${relative}/`); }
      else if (info.isFile()) entries.push({ path: relative, kind: 'file', mode: info.mode });
    }
  };
  await visit(root, '');
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

function cleanGitEnv(index?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Ignore inherited Git routing overrides: the supplied workspace owns this adapter.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  return env;
}

/** Uses only a private index. No checkout/reset/add/commit touches the real index. */
async function git(
  workspace: string,
  args: string[],
  options: { index?: string; input?: Buffer | string; signal?: AbortSignal } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: workspace, env: cleanGitEnv(options.index), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let error = ''; let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill('SIGKILL');
      reject(err);
    };
    const onAbort = (): void => fail(options.signal?.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => fail(new Error('Git snapshot operation timed out')), 30000);
    const cleanup = (): void => { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length + chunk.length > MAX_GIT_STDOUT_CHARS) fail(new Error('Unexpectedly large Git response'));
      else out += chunk;
    });
    child.stderr.on('data', (chunk: string) => { error = (error + chunk).slice(-8192); });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve(out.trim());
      else reject(new Error(`git ${args[0]} failed: ${error.trim()}`));
    });
    child.stdin.on('error', () => { /* exit handler reports Git errors */ });
    child.stdin.end(options.input);
  });
}

/** Stream a raw Git blob to a sibling temp file while verifying its SHA-256 before atomic rename. */
async function writeGitBlobToFile(workspace: string, oid: string, dest: string, expectedHash: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const tmp = path.join(path.dirname(dest), `.claw-tmp-${process.pid}-${Date.now()}-${++restoreTmpSeq}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['cat-file', 'blob', oid], { cwd: workspace, env: cleanGitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const hash = createHash('sha256');
      const writer = createWriteStream(tmp);
      let stderr = '';
      let settled = false;
      let exitCode: number | null = null;
      let writerClosed = false;
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill('SIGKILL');
        writer.destroy();
        reject(err);
      };
      const maybeFinish = (): void => {
        if (settled || exitCode === null || !writerClosed) return;
        settled = true;
        cleanup();
        if (exitCode !== 0) {
          reject(new Error(`git cat-file failed: ${stderr.trim()}`));
          return;
        }
        const digest = hash.digest('hex');
        if (digest !== expectedHash) {
          reject(new Error(`Snapshot git blob hash mismatch for ${dest}`));
          return;
        }
        resolve();
      };
      const onAbort = (): void => fail(signal?.reason ?? new Error('Aborted'));
      const timer = setTimeout(() => fail(new Error('Git snapshot blob restore timed out')), 30000);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => { hash.update(chunk); });
      child.stdout.pipe(writer);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
      child.on('error', fail);
      writer.on('error', fail);
      writer.on('close', () => { writerClosed = true; maybeFinish(); });
      child.on('close', (code) => { exitCode = code ?? 1; maybeFinish(); });
    });
    try {
      await rename(tmp, dest);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await copyFile(tmp, dest);
        await rm(tmp, { force: true }).catch(() => {});
        return;
      }
      throw renameErr;
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Local path checks are accident prevention, not isolation from a hostile host process. */
class LocalSnapshot implements SnapshotAdapter {
  private serial: Promise<unknown> = Promise.resolve();
  private readonly maxSnapshots: number;
  private readonly isExcluded: (seg: string) => boolean;

  constructor(private readonly workspace: string, options: SnapshotAdapterOptions = {}) {
    if (options.maxSnapshots !== undefined && (!Number.isSafeInteger(options.maxSnapshots) || options.maxSnapshots < 0)) {
      throw new Error('maxSnapshots must be a nonnegative integer');
    }
    this.maxSnapshots = options.maxSnapshots ?? 20;
    this.isExcluded = makeExcludeMatcher(options.exclude);
  }

  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(operation);
    this.serial = result.catch(() => {});
    return result;
  }
  private async root(): Promise<string> { return realpath(this.workspace); }
  private async storage(root: string): Promise<string> {
    // Do not allow runtime storage to be redirected through a symlink/junction.
    for (const relative of ['.claw', '.claw/snapshots']) {
      const full = path.join(root, relative);
      try { if (!(await lstat(full)).isDirectory() || (await lstat(full)).isSymbolicLink()) throw new Error('Snapshot storage must be a real directory'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await mkdir(full); }
    }
    return path.join(root, '.claw', 'snapshots');
  }
  private async pruneOldSnapshots(storage: string, keepId: string): Promise<void> {
    if (this.maxSnapshots <= 0) return;
    const items: Array<{ id: string; mtimeMs: number }> = [];
    for await (const entry of await opendir(storage)) {
      if (!idPattern.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue;
      const info = await lstat(path.join(storage, entry.name)).catch(() => null);
      if (info && info.isDirectory() && !info.isSymbolicLink()) {
        items.push({ id: entry.name, mtimeMs: info.mtimeMs });
      }
    }
    if (items.length <= this.maxSnapshots) return;
    items.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const excess = items.length - this.maxSnapshots;
    let removed = 0;
    for (const item of items) {
      if (removed >= excess) break;
      if (item.id === keepId) continue;
      await rm(path.join(storage, item.id), { recursive: true, force: true }).catch(() => {});
      removed++;
    }
  }
  private async load(id: string, signal?: AbortSignal): Promise<{ root: string; directory: string; manifest: Manifest }> {
    signal?.throwIfAborted();
    if (!idPattern.test(id)) throw new Error('Invalid snapshot ID');
    const root = await this.root();
    const directory = path.join(await this.storage(root), id);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Snapshot must be a real directory');
    const manifestFile = path.join(directory, 'manifest.json');
    const manifestInfo = await lstat(manifestFile);
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 16 * 1024 * 1024) throw new Error('Invalid snapshot manifest file');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Manifest;
    if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.entries) || (manifest.kind !== 'git-shadow' && manifest.kind !== 'backup')) {
      throw new Error('Invalid snapshot manifest');
    }
    const byPath = new Map<string, Entry>();
    for (const entry of manifest.entries) {
      safeRelative(entry.path, this.isExcluded);
      const validFileBacking = entry.kind === 'file'
        && typeof entry.hash === 'string'
        && ((entry.backup !== undefined && /^file-\d+$/.test(entry.backup))
          || (manifest.kind === 'git-shadow' && entry.blob !== undefined && oidPattern.test(entry.blob)));
      if (
        !['file', 'directory', 'symlink'].includes(entry.kind)
        || !Number.isSafeInteger(entry.mode)
        || (entry.kind === 'file' && !validFileBacking)
        || (entry.kind === 'symlink' && typeof entry.target !== 'string')
      ) {
        throw new Error('Invalid snapshot entry');
      }
      const key = normalizeSegment(entry.path);
      if (byPath.has(key)) throw new Error('Duplicate snapshot path');
      byPath.set(key, entry);
    }
    for (const key of byPath.keys()) {
      for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
        if (byPath.get(parent)?.kind !== 'directory') throw new Error('Snapshot parent must be a captured directory, never a symlink');
      }
    }
    return { root, directory, manifest };
  }
  capture(label?: string, signal?: AbortSignal): Promise<string> { return this.exclusive(async () => {
    signal?.throwIfAborted();
    const root = await this.root();
    const storage = await this.storage(root);
    const id = `snapshot-${randomUUID()}`;
    const directory = path.join(storage, id);
    await mkdir(directory);
    try {
      let isGit = false;
      try {
        const topLevel = await git(root, ['rev-parse', '--show-toplevel'], { signal });
        isGit = (await realpath(path.resolve(root, topLevel))) === root;
      } catch {
        if (signal?.aborted) throw signal.reason;
        /* non-Git directory or subdir: use local backup */
      }
      const entries = await walk(root, this.isExcluded, signal);
      const manifest: Manifest = { version: 1, id, ...(label === undefined ? {} : { label }), kind: isGit ? 'git-shadow' : 'backup', entries };
      if (isGit) {
        // Zero-copy Git shadow: hash workspace files concurrently in JS while batch-hashing into Git object store
        // without duplicating every file under .claw/snapshots/, keeping real HEAD/branch/index untouched.
        const index = path.join(directory, 'index');
        const fileEntries = entries.filter(e => e.kind === 'file');
        const hashTask = runPool(fileEntries, HASH_CONCURRENCY, async entry => {
          entry.hash = await hashFile(path.join(root, entry.path), signal);
        });
        const gitTask = (async () => {
          await git(root, ['read-tree', '--empty'], { index, signal });
          if (fileEntries.length > 0) {
            const rawOids = await git(root, ['hash-object', '--no-filters', '-w', '--stdin-paths'], {
              index,
              input: `${fileEntries.map(e => e.path).join('\n')}\n`,
              signal,
            });
            const oids = rawOids ? rawOids.split(/\r?\n/) : [];
            if (oids.length !== fileEntries.length || oids.some(oid => !oidPattern.test(oid))) {
              throw new Error('git hash-object returned unexpected blob count');
            }
            for (let i = 0; i < fileEntries.length; i++) fileEntries[i]!.blob = oids[i]!;
          }
        })();
        await Promise.all([hashTask, gitTask]);
        for (const entry of entries) {
          if (entry.kind === 'symlink') {
            entry.blob = await git(root, ['hash-object', '--no-filters', '-w', '--stdin'], {
              index,
              input: Buffer.from(entry.target!, 'utf8'),
              signal,
            });
          }
        }
        const indexLines: string[] = [];
        for (const entry of entries) {
          if (entry.kind === 'directory') continue;
          const mode = entry.kind === 'symlink' ? '120000' : entry.mode & 0o111 ? '100755' : '100644';
          indexLines.push(`${mode} ${entry.blob!}\t${entry.path}\0`);
        }
        if (indexLines.length > 0) {
          await git(root, ['update-index', '-z', '--index-info'], { index, input: indexLines.join(''), signal });
        }
        manifest.tree = await git(root, ['write-tree'], { index, signal });
        await rm(index, { force: true });
      } else {
        for (const [i, entry] of entries.entries()) {
          if (entry.kind !== 'file') continue;
          entry.backup = `file-${i}`;
          const dest = path.join(directory, entry.backup);
          await copyFile(path.join(root, entry.path), dest);
          entry.hash = await hashFile(dest, signal);
        }
      }
      const manifestPath = path.join(directory, 'manifest.json');
      await writeFile(`${manifestPath}.tmp`, JSON.stringify(manifest, null, 2), 'utf8');
      await rename(`${manifestPath}.tmp`, manifestPath);
      await this.pruneOldSnapshots(storage, id);
      return id;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }); }
  restore(id: string, signal?: AbortSignal, paths?: string[]): Promise<void> { return this.exclusive(async () => {
    const { root, directory, manifest } = await this.load(id, signal);
    const scopePaths = paths !== undefined
      ? new Set(paths.map(raw => {
          const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
          return normalizeSegment(safeRelative(norm, this.isExcluded));
        }))
      : undefined;
    const inScope = (relPath: string): boolean => !scopePaths || scopePaths.has(normalizeSegment(relPath));
    // Verify all in-scope backups or Git blobs exist before touching workspace. Never follow a backup symlink.
    const blobsToCheck = new Set<string>();
    for (const entry of manifest.entries) {
      if (entry.kind !== 'file' || !inScope(entry.path)) continue;
      if (entry.backup) {
        const backup = path.join(directory, entry.backup);
        const info = await lstat(backup);
        if (!info.isFile() || info.isSymbolicLink() || await hashFile(backup, signal) !== entry.hash) {
          throw new Error(`Snapshot backup is corrupt: ${entry.path}`);
        }
      } else if (entry.blob) {
        blobsToCheck.add(entry.blob);
      }
    }
    if (blobsToCheck.size > 0) {
      const checkOut = await git(root, ['cat-file', '--batch-check'], {
        input: `${[...blobsToCheck].join('\n')}\n`,
        signal,
      });
      const lines = checkOut ? checkOut.split(/\r?\n/) : [];
      if (lines.length !== blobsToCheck.size || lines.some(line => !/^[a-f0-9]{40,64} blob \d+$/.test(line))) {
        throw new Error('Snapshot git blob is missing or corrupt');
      }
    }
    const desired = new Map(manifest.entries.map(entry => [entry.path, entry]));
    if (scopePaths) {
      // Scoped restore: touch ONLY the explicitly requested relative paths so concurrent teammates' edits stay intact.
      for (const rawRel of paths!) {
        signal?.throwIfAborted();
        const rel = safeRelative(rawRel.trim().replace(/\\/g, '/').replace(/^\.\//, ''), this.isExcluded);
        const want = desired.get(rel);
        const full = path.join(root, rel);
        if (!want) {
          await rm(full, { force: true }).catch(() => {});
          continue;
        }
        if (want.kind === 'directory') {
          await mkdir(full, { recursive: true });
          continue;
        }
        await mkdir(path.dirname(full), { recursive: true });
        if (want.kind === 'symlink') {
          await rm(full, { force: true }).catch(() => {});
          await symlink(want.target!, full);
        } else if (want.backup) {
          await copyFile(path.join(directory, want.backup), full);
          if (process.platform !== 'win32') await chmod(full, want.mode & 0o777);
        } else {
          const cur = await lstat(full).catch(() => null);
          const unchanged = cur?.isFile() && !cur.isSymbolicLink() && (await hashFile(full, signal)) === want.hash;
          if (!unchanged) {
            await writeGitBlobToFile(root, want.blob!, full, want.hash!, signal);
          }
          if (process.platform !== 'win32') await chmod(full, want.mode & 0o777);
        }
      }
      return;
    }
    const current = await walk(root, this.isExcluded, signal);
    // Deleting files added since capture is intentional; ignored runtime/secrets survive.
    for (const entry of current.filter(entry => entry.kind !== 'directory')) {
      signal?.throwIfAborted();
      const want = desired.get(entry.path);
      if (!want || want.kind !== entry.kind || entry.kind === 'symlink') await rm(path.join(root, entry.path), { force: true });
    }
    for (const entry of current.filter(entry => entry.kind === 'directory').sort((a, b) => b.path.length - a.path.length)) {
      signal?.throwIfAborted();
      if (desired.get(entry.path)?.kind === 'directory') continue;
      try { await rmdir(path.join(root, entry.path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || desired.has(entry.path)) throw error; }
    }
    for (const entry of manifest.entries.filter(entry => entry.kind === 'directory').sort((a, b) => a.path.length - b.path.length)) {
      signal?.throwIfAborted();
      await mkdir(path.join(root, entry.path), { recursive: true });
    }
    for (const entry of manifest.entries.filter(entry => entry.kind !== 'directory')) {
      signal?.throwIfAborted();
      const full = path.join(root, entry.path);
      await mkdir(path.dirname(full), { recursive: true });
      if (entry.kind === 'symlink') {
        await symlink(entry.target!, full);
      } else if (entry.backup) {
        await copyFile(path.join(directory, entry.backup), full);
        if (process.platform !== 'win32') await chmod(full, entry.mode & 0o777);
      } else {
        const cur = await lstat(full).catch(() => null);
        const unchanged = cur?.isFile() && !cur.isSymbolicLink() && (await hashFile(full, signal)) === entry.hash;
        if (!unchanged) {
          await writeGitBlobToFile(root, entry.blob!, full, entry.hash!, signal);
        }
        if (process.platform !== 'win32') await chmod(full, entry.mode & 0o777);
      }
    }
  }); }
  diff(id: string, signal?: AbortSignal): Promise<string> { return this.exclusive(async () => {
    const { root, manifest } = await this.load(id, signal);
    const old = new Map(manifest.entries.map(entry => [entry.path, entry]));
    let head = ''; let tail = ''; let totalChars = 0;
    const add = (line: string): void => {
      let text = `${line}\n`;
      totalChars += text.length;
      const need = 7000 - head.length;
      if (need > 0) { head += text.slice(0, need); text = text.slice(need); }
      tail = (tail + text).slice(-7000);
    };
    for (const entry of await walk(root, this.isExcluded, signal)) {
      const before = old.get(entry.path);
      old.delete(entry.path);
      if (!before) add(`A ${entry.path}`);
      else if (before.kind !== entry.kind || (entry.kind === 'file' && (before.hash !== await hashFile(path.join(root, entry.path), signal) || (before.mode & 0o111) !== (entry.mode & 0o111))) || (entry.kind === 'symlink' && before.target !== entry.target)) add(`M ${entry.path}`);
    }
    for (const entry of old.values()) add(`D ${entry.path}`);
    return totalChars === 0 ? 'No workspace changes.' : totalChars <= 14000 ? head + tail : `${head}\n[... ${totalChars - 14000} characters omitted ...]\n${tail}\n[Diff truncated. Inspect narrower workspace paths.]`;
  }); }
}

class NoopSnapshot implements SnapshotAdapter {
  private readonly ids = new Set<string>();
  async capture(_label?: string, signal?: AbortSignal): Promise<string> { signal?.throwIfAborted(); const id = `noop-${randomUUID()}`; this.ids.add(id); return id; }
  async restore(id: string, signal?: AbortSignal, _paths?: string[]): Promise<void> { signal?.throwIfAborted(); if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); }
  async diff(id: string, signal?: AbortSignal): Promise<string> { signal?.throwIfAborted(); if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); return 'Noop snapshot: workspace changes are not captured or restored.'; }
}

/** Git shadow trees (zero duplicate file copies in Git roots) + local backup fallback for non-Git directories. */
export function createSnapshotAdapter(workspace: string, mode: 'noop' | 'git-shadow', options?: SnapshotAdapterOptions): SnapshotAdapter {
  if (mode === 'noop') return new NoopSnapshot();
  if (mode !== 'git-shadow') throw new Error(`Unknown snapshot mode: ${String(mode)}`);
  return new LocalSnapshot(workspace, options);
}
