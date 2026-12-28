import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { opendir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { isPathAllowedByScope, matchesPathPattern } from './path-scope.js';
import { computeFileDigest, type WorkspaceTrackerPort } from './tracker.js';
import { IGNORED_TREE_DIRS, RESERVED_DIRS, checkAbort, isReservedPart, isTempArtifact } from './text.js';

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

export const gitRootCache = new Map<string, string | null>();

export async function execGitQuick(workspace: string, args: string[], signal?: AbortSignal, timeoutMs = 10_000): Promise<string | null> {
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
      // A truncated porcelain record can look like an unrelated (deleted) file.
      if (out.length + chunk.length > 4 * 1024 * 1024) onAbort();
      else out += chunk;
    });
    child.on('error', () => finish(null));
    child.on('close', code => finish(code === 0 ? out : null));
  });
}

export async function resolveGitRoot(workspace: string, signal?: AbortSignal): Promise<string | null> {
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
): Promise<Map<string, FileStat | null> | null> {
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
  const result = new Map<string, FileStat | null>();
  await Promise.all([...relPaths].map(async rel => {
    result.set(rel, await fileStat(path.join(gitRoot, rel)));
  }));
  return result;
}

interface FileStat { full: string; size: number; mtimeMs: number }
interface ShellSnapshot {
  root: string;
  git: boolean;
  files: ReadonlyMap<string, FileStat | null>;
}

async function fileStat(full: string): Promise<FileStat | null> {
  const info = await stat(full).catch(() => null);
  return info?.isFile() ? { full, size: info.size, mtimeMs: info.mtimeMs } : null;
}

async function walkShellFiles(root: string, signal: AbortSignal) {
  const snap = await snapshotWorkspaceStats(root, signal).catch(() => null);
  return snap && !snap.capped ? snap.files : null;
}

export async function snapshotShellFiles(workspace: string, signal: AbortSignal): Promise<ShellSnapshot | null> {
  const root = await realpath(workspace).catch(() => null);
  if (!root) return null;
  const dirty = await snapshotGitDirtyStats(root, signal).catch(() => null);
  const files = dirty ?? await walkShellFiles(root, signal);
  return files && { root, git: !!dirty, files };
}

export async function attributeShellChanges(
  before: ShellSnapshot, signal: AbortSignal, tracker: WorkspaceTrackerPort, minionId: string, scope?: string[],
): Promise<void> {
  const { root, git, files } = before;
  // Compare like with like: a failed/capped second scan cannot establish deletions.
  const after = git ? await snapshotGitDirtyStats(root, signal).catch(() => null) : await walkShellFiles(root, signal);
  if (!after) return;
  for (const rel of new Set([...files.keys(), ...after.keys()])) {
    if (signal.aborted) return;
    if (scope?.length && !isPathAllowedByScope(rel, scope)) continue;
    const prev = files.get(rel);
    let cur = after.get(rel);
    // Git null = dirty and missing; undefined = no longer dirty (possibly restored to clean).
    if (cur === undefined) cur = git ? await fileStat(path.join(root, rel)) : null;
    if (!cur) {
      if (prev !== null) tracker.recordDelete(prev?.full ?? path.join(root, rel), rel, minionId);
      continue;
    }
    if (prev && prev.size === cur.size && prev.mtimeMs === cur.mtimeMs) continue;
    // Attribution is best effort: a locked or replaced output must not hide a completed command's result.
    const digest = await computeFileDigest(cur.full, signal).catch(() => {
      signal.throwIfAborted();
      return null;
    });
    if (!signal.aborted && digest !== null && tracker.getDiskDigest(cur.full) !== digest) {
      tracker.recordWrite(cur.full, rel, minionId, digest);
    }
  }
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
export async function snapshotWorkspaceStats(
  workspace: string,
  signal: AbortSignal,
  maxFiles = 5000,
): Promise<{ files: Map<string, FileStat>; capped: boolean }> {
  const files = new Map<string, FileStat>();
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
