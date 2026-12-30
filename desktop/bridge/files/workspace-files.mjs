/**
 * Workspace path safety, file preview, diff and Git status helpers for the Desktop Bridge.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { readEventsFromDisk } from './event-reader.mjs';

const execFileAsync = promisify(execFile);

export function sameWorkspace(a, b) {
  const na = resolve(String(a || ''));
  const nb = resolve(String(b || ''));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

// Only the desktop workspace history requests a lookahead; recent-runs feeds keep their own defaults.
export async function readWorkspaceRunPage(workspace, limits, read) {
  const requested = limits?.[workspace] ?? Object.entries(limits ?? {})
    .find(([path]) => path.trim() && sameWorkspace(path.trim(), workspace))?.[1];
  const limit = Number.isSafeInteger(requested) && requested > 0 ? requested : 12;
  try {
    const runs = await read(limit + 1);
    if (Array.isArray(runs)) return { runs: runs.slice(0, limit), hasMore: runs.length > limit };
  } catch {
    // Isolate a failed workspace without reporting an authoritative empty page.
  }
  return { runs: [], historyError: true };
}

export function safeResolveWorkspacePath(workspace, relPath) {
  const base = resolve(workspace);
  const target = resolve(base, relPath);
  const rel = relative(base, target);
  if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
    throw new Error(`Path escapes workspace: ${relPath}`);
  }
  return target;
}

export function safeResolveRunDir(workspace, runId, explicitDir) {
  const runsRoot = resolve(workspace, '.clawminions', 'runs');
  const legacyRoot = resolve(workspace, '.claw', 'runs');
  const candidate = explicitDir ? resolve(explicitDir) : resolve(runsRoot, runId);
  const inside = (root) => {
    const rel = relative(root, candidate);
    return Boolean(rel) && !rel.startsWith('..') && !rel.includes(`..${sep}`);
  };
  if (!inside(runsRoot) && !inside(legacyRoot)) {
    throw new Error(`Run directory escapes runs root: ${candidate}`);
  }
  return candidate;
}

export async function readWorkspaceFile(workspace, relPath) {
  const fullPath = safeResolveWorkspacePath(workspace, relPath);
  const info = await stat(fullPath);
  const maxBytes = 256 * 1024;
  if (info.size > maxBytes) {
    const raw = await readFile(fullPath, 'utf8');
    return {
      path: relPath,
      size: info.size,
      truncated: true,
      content: raw.slice(0, maxBytes),
    };
  }
  return {
    path: relPath,
    size: info.size,
    truncated: false,
    content: await readFile(fullPath, 'utf8'),
  };
}

export async function getFileDiff(workspace, relPath, options = {}) {
  const offset = Math.max(0, Number.isSafeInteger(options.offset) ? options.offset : 0);
  const limit = Math.min(2000, Math.max(1, Number.isSafeInteger(options.limit) ? options.limit : 500));
  const fullPath = safeResolveWorkspacePath(workspace, relPath);
  const cleanRel = normalize(relPath).replaceAll('\\', '/');
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['diff', 'HEAD', '--unified=3', '--', cleanRel],
      { cwd: workspace, maxBuffer: 2 * 1024 * 1024, timeout: 4000 },
    );
    if (stdout && stdout.trim()) {
      const lines = stdout.split(/\r?\n/);
      let additions = 0;
      let deletions = 0;
      for (const line of lines) {
        if (line.startsWith('+') && !line.startsWith('+++')) additions++;
        else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
      }
      const truncated = lines.length > offset + limit;
      return {
        path: relPath,
        op: 'M',
        isDiff: true,
        lines: lines.slice(offset, offset + limit),
        totalLines: lines.length,
        nextOffset: truncated ? offset + limit : undefined,
        truncated,
        additions,
        deletions,
      };
    }
  } catch {
    /* non-git repo or no HEAD commit; fall back to file content */
  }

  let isUntracked = false;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain', '--', cleanRel],
      { cwd: workspace, timeout: 2500 },
    );
    isUntracked = stdout.trim().startsWith('??');
  } catch {
    /* ignore */
  }

  try {
    const raw = await readFile(fullPath, 'utf8');
    const allLines = raw.split(/\r?\n/);
    const preview = allLines.slice(offset, offset + limit);
    return {
      path: relPath,
      op: isUntracked ? 'A' : 'M',
      isDiff: isUntracked,
      lines: isUntracked ? preview.map((line) => `+${line}`) : preview,
      truncated: allLines.length > offset + limit,
      totalLines: allLines.length,
      nextOffset: allLines.length > offset + limit ? offset + limit : undefined,
      additions: isUntracked ? allLines.length : 0,
      deletions: 0,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { path: relPath, op: 'D', isDiff: false, lines: [`(File not found on disk: ${relPath})`], truncated: false };
  }
}

export async function listGitChangedFiles(workspace) {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['status', '--porcelain', '-uall'],
      { cwd: workspace, maxBuffer: 2 * 1024 * 1024, timeout: 4000 },
    );
    const files = [];
    for (const rawLine of stdout.split(/\r?\n/)) {
      if (!rawLine || rawLine.length < 4) continue;
      const code = rawLine.slice(0, 2);
      let filePath = rawLine.slice(3).trim();
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop().trim();
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }
      if (!filePath || filePath.startsWith('.clawminions/') || filePath.startsWith('.claw/')) continue;
      let op = 'M';
      if (code.includes('?') || code.includes('A')) op = 'A';
      else if (code.includes('D')) op = 'D';
      files.push({ path: filePath, op });
    }
    return files;
  } catch {
    return [];
  }
}

export async function readRunEventsFile(runDir, fallbackRunId, options = {}) {
  return readEventsFromDisk(runDir, { ...options, fallbackRunId });
}
