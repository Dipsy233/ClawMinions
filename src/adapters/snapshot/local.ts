import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, opendir, readFile, realpath, rename, rmdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SnapshotAdapter } from '../../core/types/index.js';
import { HASH_CONCURRENCY, hashFile, idPattern, inspectScope, makeExcludeMatcher, normalizeSegment, runPool, safeRelative, walk } from './files.js';
import { git, gitBlobHashes, oidPattern, replaceSnapshotFile } from './git.js';
import { workspaceSnapshotsDir } from '../../shared/workspace-paths.js';
import type { Entry, Manifest, SnapshotAdapterOptions } from './types.js';

const MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const workspaceQueues = new Map<string, Promise<void>>();

/** Local path checks are accident prevention, not isolation from a hostile host process. */
export class LocalSnapshot implements SnapshotAdapter {
  private readonly maxSnapshots: number;
  private readonly isExcluded: (seg: string) => boolean;

  constructor(private readonly workspace: string, options: SnapshotAdapterOptions = {}) {
    if (options.maxSnapshots !== undefined && (!Number.isSafeInteger(options.maxSnapshots) || options.maxSnapshots < 0)) {
      throw new Error('maxSnapshots must be a nonnegative integer');
    }
    this.maxSnapshots = options.maxSnapshots ?? 20;
    this.isExcluded = makeExcludeMatcher(options.exclude);
  }

  private async exclusive<T>(signal: AbortSignal | undefined, operation: (root: string) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    // Resolve and enqueue before the first await so aliases cannot overtake each other.
    const root = realpathSync.native(this.workspace);
    const key = normalizeSegment(root);
    const previous = workspaceQueues.get(key) ?? Promise.resolve();
    const result = previous.then(() => {
      signal?.throwIfAborted();
      return operation(root);
    });
    const tail = result.then(() => {}, () => {});
    workspaceQueues.set(key, tail);
    try {
      return await result;
    } finally {
      if (workspaceQueues.get(key) === tail) workspaceQueues.delete(key);
    }
  }
  private async storage(root: string): Promise<string> {
    // Do not allow runtime storage to be redirected through a symlink/junction.
    const storage = workspaceSnapshotsDir(root);
    for (const full of [path.dirname(storage), storage]) {
      try { if (!(await lstat(full)).isDirectory() || (await lstat(full)).isSymbolicLink()) throw new Error('Snapshot storage must be a real directory'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await mkdir(full); }
    }
    return storage;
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
  private async load(root: string, id: string): Promise<{ directory: string; manifest: Manifest }> {
    if (!idPattern.test(id)) throw new Error('Invalid snapshot ID');
    const directory = path.join(await this.storage(root), id);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Snapshot must be a real directory');
    const manifestFile = path.join(directory, 'manifest.json');
    const manifestInfo = await lstat(manifestFile);
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > MAX_MANIFEST_BYTES) throw new Error('Invalid snapshot manifest file');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Manifest;
    if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.entries) || (manifest.kind !== 'git-shadow' && manifest.kind !== 'backup')) {
      throw new Error('Invalid snapshot manifest');
    }
    const byPath = new Map<string, Entry>();
    for (const entry of manifest.entries) {
      safeRelative(entry.path, this.isExcluded);
      const validFileBacking = typeof entry.hash === 'string' && /^[a-f0-9]{64}$/.test(entry.hash)
        && (entry.backup !== undefined
          ? typeof entry.backup === 'string' && /^file-\d+$/.test(entry.backup)
          : manifest.kind === 'git-shadow' && typeof entry.blob === 'string' && oidPattern.test(entry.blob));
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
    return { directory, manifest };
  }
  capture(label?: string, signal?: AbortSignal): Promise<string> { return this.exclusive(signal, async root => {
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
        // Derive the manifest from the stored bytes, not a second, racing read of the workspace.
        const index = path.join(directory, 'index');
        const fileEntries = entries.filter(e => e.kind === 'file');
        await git(root, ['read-tree', '--empty'], { index, signal });
        if (fileEntries.length > 0) {
          const rawOids = await git(root, ['hash-object', '--no-filters', '-w', '--stdin-paths'], {
            index,
            input: `${fileEntries.map(e => `./${e.path}`).join('\n')}\n`,
            signal,
          });
          const oids = rawOids ? rawOids.split(/\r?\n/) : [];
          if (oids.length !== fileEntries.length || oids.some(oid => !oidPattern.test(oid))) {
            throw new Error('git hash-object returned unexpected blob count');
          }
          const hashes = await gitBlobHashes(root, oids, signal);
          for (const [i, entry] of fileEntries.entries()) {
            entry.blob = oids[i]!;
            entry.hash = hashes.get(entry.blob)!;
          }
        }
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
      const json = JSON.stringify(manifest);
      if (Buffer.byteLength(json) > MAX_MANIFEST_BYTES) throw new Error('Snapshot manifest exceeds 16 MiB; exclude more files.');
      await writeFile(`${manifestPath}.tmp`, json, { encoding: 'utf8', signal });
      await rename(`${manifestPath}.tmp`, manifestPath);
      await this.pruneOldSnapshots(storage, id);
      return id;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }); }
  restore(id: string, signal?: AbortSignal, paths?: string[]): Promise<void> { return this.exclusive(signal, async root => {
    const { directory, manifest } = await this.load(root, id);
    // Keep the manifest spelling for writes, using one normalized key for preflight, lookup and deletion.
    const scopePaths = paths === undefined ? undefined : new Map(paths.map(raw => {
      const rel = safeRelative(raw.replace(/\\/g, '/').replace(/^\.\//, ''), this.isExcluded);
      return [normalizeSegment(rel), rel];
    }));
    const entries = scopePaths ? manifest.entries.filter(e => scopePaths.has(normalizeSegment(e.path))) : manifest.entries;
    const desired = new Map(entries.map(entry => [entry.path, entry]));
    if (scopePaths) {
      for (const entry of entries) scopePaths.set(normalizeSegment(entry.path), entry.path);
    }
    const current = scopePaths ? await inspectScope(root, scopePaths.values(), signal) : await walk(root, this.isExcluded, signal);
    const existing = new Set(current.filter(e => e.kind === 'file').map(e => e.path));
    const files = entries.filter(e => e.kind === 'file');
    const unchanged = new Set<string>();
    await runPool(files, HASH_CONCURRENCY, async entry => {
      if (entry.backup) {
        const backup = path.join(directory, entry.backup);
        const info = await lstat(backup);
        if (!info.isFile() || info.isSymbolicLink() || await hashFile(backup, signal) !== entry.hash) {
          throw new Error(`Snapshot backup is corrupt: ${entry.path}`);
        }
      } else if (existing.has(entry.path) && await hashFile(path.join(root, entry.path), signal) === entry.hash) {
        unchanged.add(entry.path);
      }
    });
    // Check even unchanged blobs, but only stage bytes that must actually be restored.
    // Keep staging outside the mutable tree, including when a file replaces a directory.
    const blobs = files.filter(e => !e.backup);
    const changed = blobs.filter(e => !unchanged.has(e.path));
    const staging = changed.length ? await mkdtemp(path.join(path.dirname(directory), '.claw-tmp-')) : undefined;
    try {
      const staged = new Map(changed.map(e => [e.blob!, path.join(staging!, e.blob!)]));
      const hashes = await gitBlobHashes(root, blobs.map(e => e.blob!), signal, staged);
      for (const entry of blobs) {
        if (hashes.get(entry.blob!) !== entry.hash) throw new Error(`Snapshot git blob hash mismatch for ${entry.path}`);
      }
      // Deleting files added since capture is intentional; ignored runtime/secrets survive.
      for (const entry of current.filter(entry => entry.kind !== 'directory')) {
        signal?.throwIfAborted();
        const want = desired.get(entry.path);
        if (!want || want.kind !== entry.kind || entry.kind === 'symlink') await rm(path.join(root, entry.path), { force: true });
      }
      for (const entry of current.filter(entry => entry.kind === 'directory').sort((a, b) => b.path.length - a.path.length)) {
        signal?.throwIfAborted();
        const want = desired.get(entry.path);
        if (want?.kind === 'directory' || (scopePaths && !want)) continue;
        try { await rmdir(path.join(root, entry.path)); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || want) throw error; }
      }
      for (const entry of entries.filter(entry => entry.kind === 'directory').sort((a, b) => a.path.length - b.path.length)) {
        signal?.throwIfAborted();
        await mkdir(path.join(root, entry.path), { recursive: true });
      }
      for (const entry of entries.filter(entry => entry.kind !== 'directory')) {
        signal?.throwIfAborted();
        const full = path.join(root, entry.path);
        await mkdir(path.dirname(full), { recursive: true });
        if (entry.kind === 'symlink') {
          await symlink(entry.target!, full);
        } else {
          if (!unchanged.has(entry.path)) {
            const source = entry.backup ? path.join(directory, entry.backup) : staged.get(entry.blob!)!;
            await replaceSnapshotFile(source, full, signal);
          }
          if (process.platform !== 'win32') await chmod(full, entry.mode & 0o777);
        }
      }
    } finally {
      if (staging) await rm(staging, { recursive: true, force: true });
    }
  }); }
  diff(id: string, signal?: AbortSignal): Promise<string> { return this.exclusive(signal, async root => {
    const { manifest } = await this.load(root, id);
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

