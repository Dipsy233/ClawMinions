import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, opendir, readFile, realpath, rename, rmdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SnapshotAdapter } from '../../core/types/index.js';
import { HASH_CONCURRENCY, hashFile, idPattern, makeExcludeMatcher, normalizeSegment, runPool, safeRelative, walk } from './files.js';
import { git, oidPattern, writeGitBlobToFile } from './git.js';
import { workspaceSnapshotsDir } from '../../shared/workspace-paths.js';
import type { Entry, Manifest, SnapshotAdapterOptions } from './types.js';

/** Local path checks are accident prevention, not isolation from a hostile host process. */
export class LocalSnapshot implements SnapshotAdapter {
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
        // without duplicating every file under .clawminions/snapshots/, keeping real HEAD/branch/index untouched.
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

