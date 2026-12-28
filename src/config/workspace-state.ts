import { lstat, mkdir, readdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import {
  legacyWorkspaceStateDir,
  workspaceLatestFile,
  workspaceRunsDir,
  workspaceStateDir,
} from '../shared/workspace-paths.js';
import { removeRunIndexEntry } from './runs-index.js';

const exists = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

async function uniquePath(base: string): Promise<string> {
  if (!(await exists(base))) return base;
  for (let i = 1; i < 1000; i++) {
    const candidate = `${base}.${i}`;
    if (!(await exists(candidate))) return candidate;
  }
  return `${base}-${Date.now()}`;
}

async function moveLegacyEntry(
  source: string,
  target: string,
  backupRoot: string,
  legacyRoot: string,
): Promise<void> {
  if (!(await exists(target))) {
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
    return;
  }
  const [sourceInfo, targetInfo] = await Promise.all([lstat(source), lstat(target)]);
  if (sourceInfo.isDirectory() && !sourceInfo.isSymbolicLink() && targetInfo.isDirectory() && !targetInfo.isSymbolicLink()) {
    for (const child of await readdir(source)) {
      await moveLegacyEntry(join(source, child), join(target, child), backupRoot, legacyRoot);
    }
    await rmdir(source).catch(() => {});
    return;
  }
  // Both sides hold a file (or a file/directory mismatch): preserve the legacy copy under .legacy/.
  const rel = relative(legacyRoot, source).replace(/\\/g, '/');
  const backup = await uniquePath(join(backupRoot, rel));
  await mkdir(dirname(backup), { recursive: true });
  await rename(source, backup);
}

async function rewriteLatestPointer(workspace: string, legacyRoot: string, nextRoot: string): Promise<void> {
  const latestFile = workspaceLatestFile(workspace);
  let raw: string;
  try { raw = await readFile(latestFile, 'utf8'); } catch { return; }
  let parsed: { runId?: string; directory?: string };
  try { parsed = JSON.parse(raw) as { runId?: string; directory?: string }; } catch { return; }
  if (!parsed || typeof parsed !== 'object') return;
  const legacyPrefix = `${resolve(legacyRoot)}${process.platform === 'win32' ? '\\' : '/'}`;
  const legacyPosixPrefix = `${resolve(legacyRoot).replace(/\\/g, '/')}/`;
  let changed = false;
  if (typeof parsed.directory === 'string') {
    const resolved = resolve(parsed.directory);
    const normalized = resolved.replace(/\\/g, '/');
    if (resolved.startsWith(legacyPrefix) || normalized.startsWith(legacyPosixPrefix)) {
      const suffix = normalized.slice(legacyPosixPrefix.length);
      parsed.directory = join(nextRoot, ...suffix.split('/'));
      changed = true;
    }
  }
  if (changed) await writeFile(latestFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
}

/**
 * One-way migration from legacy `<workspace>/.claw` runtime storage to the unified
 * `<workspace>/.clawminions` directory. Conflicts are preserved under `.clawminions/.legacy/`.
 * Safe to call repeatedly and on workspaces without legacy data.
 */
export async function migrateLegacyWorkspaceState(workspace: string): Promise<boolean> {
  const legacyRoot = legacyWorkspaceStateDir(workspace);
  if (!(await exists(legacyRoot))) return false;
  const legacyStat = await lstat(legacyRoot);
  if (!legacyStat.isDirectory() || legacyStat.isSymbolicLink()) return false;
  const nextRoot = workspaceStateDir(workspace);
  await mkdir(nextRoot, { recursive: true });
  const backupRoot = join(nextRoot, '.legacy');
  for (const entry of await readdir(legacyRoot)) {
    await moveLegacyEntry(join(legacyRoot, entry), join(nextRoot, entry), backupRoot, legacyRoot);
  }
  await rmdir(legacyRoot).catch(() => {});
  await rewriteLatestPointer(workspace, legacyRoot, nextRoot);
  return true;
}

/** Keep the newest `maxRuns` run directories, never deleting protected/active runs. 0 disables GC. */
export async function pruneOldRuns(
  workspace: string,
  options: { maxRuns: number; keepRunIds?: string[]; keepDirectories?: string[] },
): Promise<string[]> {
  if (!Number.isSafeInteger(options.maxRuns) || options.maxRuns <= 0) return [];
  const root = workspaceRunsDir(workspace);
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const names = entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort().reverse();
  const protectedIds = new Set(options.keepRunIds ?? []);
  const directoryKey = (dir: string) => process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
  const protectedDirs = new Set((options.keepDirectories ?? []).map(directoryKey));
  const kept: string[] = [];
  const removed: string[] = [];
  for (const name of names) {
    const full = join(root, name);
    if (protectedIds.has(name) || protectedDirs.has(directoryKey(full))) {
      kept.push(name);
      continue;
    }
    if (kept.length < options.maxRuns) {
      kept.push(name);
      continue;
    }
    try {
      await rm(full, { recursive: true, force: true });
      removed.push(name);
    } catch {
      // A locked or otherwise undeletable run must remain discoverable in the index.
    }
  }
  if (removed.length > 0) {
    await removeRunIndexEntry(workspace, removed).catch(() => {});
  }
  return removed;
}

