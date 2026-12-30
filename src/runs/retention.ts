import { readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { workspaceRunsDir } from '../workspace/index.js';
import { removeRunIndexEntry } from './index-store.js';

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
