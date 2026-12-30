import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  legacyWorkspaceLatestFile,
  legacyWorkspaceRunsDir,
  workspaceLatestFile,
  workspaceRunsDir,
} from '../workspace/index.js';

export interface RunPointer {
  runId?: string;
  directory?: string;
}

const exists = (path: string): Promise<boolean> => stat(path).then(() => true, () => false);

/** Read `<workspace>/.clawminions/latest.json`, falling back to legacy `<workspace>/.claw/latest.json`. */
export async function readLatestRunPointer(workspace: string): Promise<RunPointer | undefined> {
  for (const file of [workspaceLatestFile(workspace), legacyWorkspaceLatestFile(workspace)]) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8')) as RunPointer;
      if (parsed && typeof parsed === 'object' && (parsed.directory || parsed.runId)) return parsed;
    } catch { /* missing or malformed pointer */ }
  }
  return undefined;
}

async function findRunById(workspace: string, runId: string): Promise<string | undefined> {
  for (const root of [workspaceRunsDir(workspace), legacyWorkspaceRunsDir(workspace)]) {
    const candidate = join(root, runId);
    if (await exists(candidate)) return candidate;
  }
  return undefined;
}

async function findNewestRunDir(workspace: string): Promise<string | undefined> {
  for (const root of [workspaceRunsDir(workspace), legacyWorkspaceRunsDir(workspace)]) {
    const names = (await readdir(root, { withFileTypes: true }).catch(() => []))
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort()
      .reverse();
    for (const name of names) {
      const candidate = join(root, name);
      if (await exists(join(candidate, 'state.json')) || await exists(join(candidate, 'events.jsonl'))) return candidate;
    }
  }
  return undefined;
}

/** Resolve the latest run directory, tolerating unmigrated legacy `.claw` data and stale pointers. */
export async function resolveLatestRunDir(workspace: string): Promise<string> {
  const ws = resolve(workspace);
  const latest = await readLatestRunPointer(ws);
  if (latest?.directory) {
    const pointed = resolve(latest.directory);
    if (await exists(pointed)) return pointed;
    const relocated = latest.runId ? await findRunById(ws, latest.runId) : undefined;
    if (relocated) return relocated;
  }
  if (latest?.runId) {
    const found = await findRunById(ws, latest.runId);
    if (found) return found;
  }
  const newest = await findNewestRunDir(ws);
  if (newest) return newest;
  throw new Error(`No run history found under ${workspaceRunsDir(ws)} (or legacy ${legacyWorkspaceRunsDir(ws)})`);
}

export async function resolveRunDirectory(target: string | undefined, workspace: string): Promise<string> {
  if (!target || target === 'latest') return resolveLatestRunDir(workspace);
  // Bare runId (no path separators): look up under <workspace>/.clawminions/runs/<runId> first
  // so callers do not accidentally stat `<process.cwd()>/<runId>` when cwd differs from workspace.
  const trimmed = target.trim();
  const isBareRunId = !trimmed.includes('/') && !trimmed.includes('\\') && trimmed !== '.' && trimmed !== '..';
  if (isBareRunId) {
    const byId = await findRunById(workspace, trimmed);
    if (byId) return byId;
  }
  const abs = resolve(trimmed);
  try {
    const info = await stat(abs);
    return info.isFile() ? dirname(abs) : abs;
  } catch (err) {
    // Also tolerate relative path against workspace or relocated runId basename.
    const wsRel = resolve(workspace, trimmed);
    if (wsRel !== abs) {
      const wsInfo = await stat(wsRel).catch(() => null);
      if (wsInfo) return wsInfo.isFile() ? dirname(wsRel) : wsRel;
    }
    throw err;
  }
}
