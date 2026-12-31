import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, opendir, readlink, rm } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../platform/index.js';
import type { Entry } from './types.js';

export const DEFAULT_EXCLUDED_DIRS = [
  '.git', '.claw', '.clawminions', 'node_modules', 'dist', 'build', 'coverage',
  '.next', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache',
];
export const idPattern = /^snapshot-[a-f0-9-]+$/;

export const HASH_CONCURRENCY = 16;

export async function runPool<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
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
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => worker());
  try {
    await Promise.all(workers);
  } catch (error) {
    // Drain in-flight reads before another snapshot operation can prune their files.
    idx = items.length;
    await Promise.allSettled(workers);
    throw error;
  }
}

export function normalizeSegment(name: string): string {
  return process.platform === 'win32' ? name.toLowerCase() : name;
}

export function makeExcludeMatcher(extra?: string[]): (name: string) => boolean {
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

export function safeRelative(name: string, isExcluded: (seg: string) => boolean): string {
  const parts = name.split('/');
  if (
    !name
    || name.includes('\\')
    || /[\r\n\0]/.test(name)
    || (process.platform === 'win32' && (name.includes(':') || parts.some(part => /[. ]$/.test(part))))
    || path.posix.isAbsolute(name)
    || parts.some(part => !part || part === '..' || part === '.' || isExcluded(part))
  ) {
    throw new Error(`Unsafe snapshot path: ${name}`);
  }
  return name;
}

/** Inspect only requested paths. As with walk(), never descend through a link or junction. */
export async function inspectScope(root: string, paths: Iterable<string>, signal?: AbortSignal): Promise<Pick<Entry, 'path' | 'kind'>[]> {
  const current: Pick<Entry, 'path' | 'kind'>[] = [];
  const directories = new Set<string>();
  for (const rel of paths) {
    signal?.throwIfAborted();
    const target = path.join(root, rel);
    let full = root;
    for (const part of rel.split('/')) {
      full = path.join(full, part);
      if (full !== target && directories.has(full)) continue;
      const info = await lstat(full).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
      });
      if (!info) break;
      if (full === target) {
        current.push({ path: rel, kind: info.isSymbolicLink() ? 'symlink' : info.isDirectory() ? 'directory' : 'file' });
      } else {
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe snapshot parent: ${rel}`);
        directories.add(full);
      }
    }
  }
  return current;
}

export async function hashFile(file: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file, signal ? { signal } : undefined)) hash.update(chunk);
  return hash.digest('hex');
}

export async function walk(root: string, isExcluded: (seg: string) => boolean, signal?: AbortSignal): Promise<Entry[]> {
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

/** Publish a verified file via a sibling temp for both Git and backup restores. */
export async function replaceSnapshotFile(source: string, dest: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const tmp = path.join(path.dirname(dest), `.claw-tmp-${randomUUID()}`);
  try {
    await copyFile(source, tmp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await renameWithRetry(tmp, dest, { signal, initialDelayMs: 20 });
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}
