import { readdir, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { RunMetaFile } from '../adapters/telemetry/index.js';
import {
  isRecord,
  legacyWorkspaceRunsDir,
  readJsonOptional,
  workspaceRunsDir,
  workspaceRunsIndexFile,
  writeFileAtomic,
} from './paths.js';
import type { ListRecentRunsOptions, RecentRunSummary } from './types.js';

export type { RunMetaFile };

const INDEX_VERSION = 1;
const DEFAULT_LIMIT = 12;

interface RunsIndexDocument {
  version: number;
  runs: RecentRunSummary[];
}

const writeChains = new Map<string, Promise<void>>();

function workspaceKey(workspace: string): string {
  const norm = resolve(workspace).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function enqueueWorkspaceWrite<T>(workspace: string, task: () => Promise<T>): Promise<T> {
  const key = workspaceKey(workspace);
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(() => {
    if (writeChains.get(key) === tail) writeChains.delete(key);
  }, () => {
    if (writeChains.get(key) === tail) writeChains.delete(key);
  });
  writeChains.set(key, tail);
  return next;
}

function normalizeGoal(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

function normalizePreview(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 160);
  return cleaned || undefined;
}

function normalizeIso(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function normalizeSummary(raw: unknown): RecentRunSummary | null {
  if (!isRecord(raw)) return null;
  const runId = typeof raw.runId === 'string' ? raw.runId.trim() : '';
  const directory = typeof raw.directory === 'string' ? raw.directory.trim() : '';
  if (!runId || !directory) return null;
  const fallbackIso = new Date(0).toISOString();
  const updatedAt = normalizeIso(raw.updatedAt, fallbackIso);
  const createdAt = typeof raw.createdAt === 'string' && raw.createdAt.trim()
    ? normalizeIso(raw.createdAt, updatedAt)
    : undefined;
  const totalTokens = typeof raw.totalTokens === 'number' && Number.isFinite(raw.totalTokens) && raw.totalTokens >= 0
    ? raw.totalTokens
    : 0;
  const rawMinions = raw.minions ?? raw.minionCount;
  const minions = typeof rawMinions === 'number' && Number.isSafeInteger(rawMinions) && rawMinions >= 0
    ? rawMinions
    : undefined;
  const lastPreview = normalizePreview(raw.lastPreview);
  return {
    runId,
    directory,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown',
    goal: normalizeGoal(raw.goal),
    ...(createdAt ? { createdAt } : {}),
    updatedAt,
    totalTokens,
    ...(minions !== undefined ? { minions } : {}),
    ...(lastPreview ? { lastPreview } : {}),
  };
}

function sortSummaries(runs: RecentRunSummary[]): RecentRunSummary[] {
  return [...runs].sort((a, b) => {
    const ta = Date.parse(a.updatedAt);
    const tb = Date.parse(b.updatedAt);
    const diff = (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
    if (diff !== 0) return diff;
    return b.runId.localeCompare(a.runId);
  });
}

async function readIndexFile(workspace: string): Promise<RecentRunSummary[] | undefined> {
  const file = workspaceRunsIndexFile(workspace);
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (isRecord(parsed) && parsed.version === INDEX_VERSION && Array.isArray(parsed.runs)) {
      return parsed.runs.map(normalizeSummary).filter((item): item is RecentRunSummary => item !== null);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function writeIndexFile(workspace: string, runs: RecentRunSummary[]): Promise<void> {
  const doc: RunsIndexDocument = {
    version: INDEX_VERSION,
    runs: sortSummaries(runs),
  };
  await writeFileAtomic(workspaceRunsIndexFile(workspace), `${JSON.stringify(doc)}\n`);
}

/** Build a lightweight index entry for a single run directory, preferring tiny `meta.json`. */
export async function inspectRunDirectory(dir: string, dirName: string): Promise<RecentRunSummary | null> {
  const metaPath = join(dir, 'meta.json');
  const metaRaw = await readJsonOptional(metaPath);
  if (metaRaw && typeof metaRaw.runId === 'string' && metaRaw.runId.trim()) {
    const st = await stat(metaPath).catch(() => undefined);
    const fallbackIso = st ? st.mtime.toISOString() : new Date().toISOString();
    const updatedAt = normalizeIso(metaRaw.updatedAt, fallbackIso);
    const createdAt = normalizeIso(metaRaw.createdAt, updatedAt);
    const rawMinions = metaRaw.minionCount ?? metaRaw.minions;
    const minions = typeof rawMinions === 'number' && Number.isSafeInteger(rawMinions) && rawMinions >= 0
      ? rawMinions
      : undefined;
    const lastPreview = normalizePreview(metaRaw.lastPreview);
    return {
      runId: metaRaw.runId.trim() || dirName,
      directory: dir,
      status: typeof metaRaw.status === 'string' && metaRaw.status.trim() ? metaRaw.status.trim() : 'unknown',
      goal: normalizeGoal(metaRaw.goal),
      createdAt,
      updatedAt,
      totalTokens: typeof metaRaw.totalTokens === 'number' && Number.isFinite(metaRaw.totalTokens) ? metaRaw.totalTokens : 0,
      ...(minions !== undefined ? { minions } : {}),
      ...(lastPreview ? { lastPreview } : {}),
    };
  }

  // Legacy run directory fallback without `meta.json`: read state.json + summary.json cleanly.
  const statePath = join(dir, 'state.json');
  const st = await stat(statePath).catch(() => undefined);
  if (!st || !st.isFile()) return null;
  const [state, summary] = await Promise.all([
    readJsonOptional(statePath),
    readJsonOptional(join(dir, 'summary.json')),
  ]);
  if (!state) return null;
  const summaryUsage = isRecord(summary?.usage) ? summary.usage : undefined;
  const stateUsage = isRecord(state.usage) ? state.usage : undefined;
  const totalTokens = typeof summaryUsage?.totalTokens === 'number' && Number.isFinite(summaryUsage.totalTokens)
    ? summaryUsage.totalTokens
    : (typeof stateUsage?.totalTokens === 'number' && Number.isFinite(stateUsage.totalTokens) ? stateUsage.totalTokens : 0);
  const minionsArr = Array.isArray(state.minions) ? state.minions : undefined;
  const userMsgs = Array.isArray(state.userMessages) ? state.userMessages : undefined;
  const lastUserMsg = userMsgs?.length && isRecord(userMsgs[userMsgs.length - 1])
    ? userMsgs[userMsgs.length - 1]!.content
    : undefined;
  const lastPreview = normalizePreview(state.output ?? lastUserMsg);
  const updatedAt = st.mtime.toISOString();
  const createdAt = st.birthtimeMs > 0 ? st.birthtime.toISOString() : updatedAt;
  return {
    runId: typeof state.runId === 'string' && state.runId.trim() ? state.runId.trim() : dirName,
    directory: dir,
    status: typeof state.status === 'string' && state.status.trim() ? state.status.trim() : 'unknown',
    goal: normalizeGoal(state.goal),
    createdAt,
    updatedAt,
    totalTokens,
    ...(minionsArr ? { minions: minionsArr.length } : {}),
    ...(lastPreview ? { lastPreview } : {}),
  };
}

/** Resolve all existing run directories across `.clawminions/runs` (and legacy `.claw/runs` fallback). */
async function listRunDirectories(workspace: string): Promise<Array<{ name: string; dir: string }>> {
  const roots = [workspaceRunsDir(workspace), legacyWorkspaceRunsDir(workspace)];
  for (const root of roots) {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const dirs = entries
      .filter(entry => entry.isDirectory())
      .map(entry => ({ name: entry.name, dir: join(root, entry.name) }));
    if (dirs.length > 0) return dirs;
  }
  return [];
}

/** Scan `runs/` and atomically rebuild `<workspace>/.clawminions/runs-index.json`. */
export async function rebuildRunsIndex(workspace: string): Promise<RecentRunSummary[]> {
  return enqueueWorkspaceWrite(workspace, async () => {
    const dirs = await listRunDirectories(workspace);
    const inspected = await Promise.all(dirs.map(({ name, dir }) => inspectRunDirectory(dir, name)));
    const byId = new Map<string, RecentRunSummary>();
    for (const item of inspected) {
      if (!item) continue;
      byId.set(item.runId, item);
    }
    const sorted = sortSummaries([...byId.values()]);
    await writeIndexFile(workspace, sorted);
    return sorted;
  });
}

/** Wait for any pending runs-index write operations for `workspace` to settle (used on graceful shutdown). */
export async function flushRunsIndex(workspace: string): Promise<void> {
  const pending = writeChains.get(workspaceKey(workspace));
  if (pending) await pending.catch(() => {});
}

/** Insert or update a single run entry in `<workspace>/.clawminions/runs-index.json`. */
export async function upsertRunIndexEntry(workspace: string, summary: RecentRunSummary): Promise<void> {
  const normalized = normalizeSummary(summary);
  if (!normalized) return;
  await enqueueWorkspaceWrite(workspace, async () => {
    const existing = (await readIndexFile(workspace)) ?? [];
    const byId = new Map<string, RecentRunSummary>();
    for (const item of existing) byId.set(item.runId, item);
    const prev = byId.get(normalized.runId);
    byId.set(normalized.runId, {
      ...(prev ?? {}),
      ...normalized,
      createdAt: normalized.createdAt ?? prev?.createdAt ?? normalized.updatedAt,
      goal: normalized.goal || prev?.goal || '',
      totalTokens: Math.max(0, normalized.totalTokens || prev?.totalTokens || 0),
    });
    await writeIndexFile(workspace, [...byId.values()]);
  });
}

/** Remove one or more run entries from `<workspace>/.clawminions/runs-index.json`. */
export async function removeRunIndexEntry(workspace: string, runId: string | string[]): Promise<boolean> {
  const targets = new Set((Array.isArray(runId) ? runId : [runId]).map(id => id.trim()).filter(Boolean));
  if (targets.size === 0) return false;
  return enqueueWorkspaceWrite(workspace, async () => {
    const existing = await readIndexFile(workspace);
    if (!existing) return false;
    const next = existing.filter(item => !targets.has(item.runId));
    if (next.length === existing.length) return false;
    await writeIndexFile(workspace, next);
    return true;
  });
}

/** Build a `RecentRunSummary` from a persisted runtime state snapshot and run metadata. */
export function buildRunSummaryFromState(options: {
  runId: string;
  directory: string;
  state?: Record<string, unknown>;
  totalTokens?: number;
  createdAt?: string;
  updatedAt?: string;
}): RecentRunSummary {
  const { runId, directory, state } = options;
  const nowIso = options.updatedAt ?? new Date().toISOString();
  const stateUsage = isRecord(state?.usage) ? state.usage : undefined;
  const totalTokens = typeof options.totalTokens === 'number' && Number.isFinite(options.totalTokens)
    ? options.totalTokens
    : (typeof stateUsage?.totalTokens === 'number' && Number.isFinite(stateUsage.totalTokens) ? stateUsage.totalTokens : 0);
  const minionsArr = Array.isArray(state?.minions) ? state.minions : undefined;
  const userMsgs = Array.isArray(state?.userMessages) ? state.userMessages : undefined;
  const lastUserMsg = userMsgs?.length && isRecord(userMsgs[userMsgs.length - 1])
    ? userMsgs[userMsgs.length - 1]!.content
    : undefined;
  const lastPreview = normalizePreview(state?.output ?? lastUserMsg);
  return {
    runId,
    directory,
    status: typeof state?.status === 'string' && state.status.trim() ? state.status.trim() : 'running',
    goal: normalizeGoal(state?.goal),
    ...(options.createdAt ? { createdAt: options.createdAt } : {}),
    updatedAt: nowIso,
    totalTokens,
    ...(minionsArr ? { minions: minionsArr.length } : {}),
    ...(lastPreview ? { lastPreview } : {}),
  };
}

/** Read runs from `runs-index.json` (auto-rebuilding/reconciling missing dirs), sorted by `updatedAt` desc. */
export async function queryRunsIndex(
  workspace: string,
  options?: number | ListRecentRunsOptions,
): Promise<RecentRunSummary[]> {
  const opts: ListRecentRunsOptions = typeof options === 'number'
    ? { limit: options }
    : (options ?? {});
  const limit = opts.limit !== undefined && Number.isFinite(opts.limit) && opts.limit >= 0
    ? Math.floor(opts.limit)
    : DEFAULT_LIMIT;
  const offset = opts.offset !== undefined && Number.isFinite(opts.offset) && opts.offset > 0
    ? Math.floor(opts.offset)
    : 0;
  const query = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';

  const [indexed, dirs] = await Promise.all([
    readIndexFile(workspace),
    listRunDirectories(workspace),
  ]);

  let runs: RecentRunSummary[];
  if (!indexed) {
    if (dirs.length === 0) return [];
    runs = await rebuildRunsIndex(workspace);
  } else {
    const dirByKey = new Map<string, { name: string; dir: string }>();
    for (const d of dirs) {
      dirByKey.set(workspaceKey(d.dir), d);
      dirByKey.set(d.name, d);
    }
    const byId = new Map<string, RecentRunSummary>();
    let dirty = false;
    for (const item of indexed) {
      if (dirByKey.has(workspaceKey(item.directory)) || dirByKey.has(item.runId)) {
        byId.set(item.runId, item);
      } else {
        dirty = true;
      }
    }
    const indexedDirs = new Set([...byId.values()].map(item => workspaceKey(item.directory)));
    const missing = dirs.filter(d => !byId.has(d.name) && !indexedDirs.has(workspaceKey(d.dir)));
    if (missing.length > 0) {
      const added = await Promise.all(missing.map(({ name, dir }) => inspectRunDirectory(dir, name)));
      for (const item of added) {
        if (!item) continue;
        byId.set(item.runId, item);
        dirty = true;
      }
    }
    runs = sortSummaries([...byId.values()]);
    if (dirty) {
      await enqueueWorkspaceWrite(workspace, () => writeIndexFile(workspace, runs)).catch(() => {});
    }
  }

  const filtered = query
    ? runs.filter(item =>
        item.goal.toLowerCase().includes(query)
        || item.runId.toLowerCase().includes(query)
        || (item.lastPreview?.toLowerCase().includes(query) ?? false),
      )
    : runs;

  return limit === 0 ? [] : filtered.slice(offset, offset + limit);
}
