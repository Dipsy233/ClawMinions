import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { lstat, realpath, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkAbort, isReservedPart } from './text.js';

let atomicWriteSeq = 0;
/** Write via a sibling temp file + rename so concurrent readers never observe half-written files; preserves symlinks and Windows locks. */
export async function atomicWriteUtf8(filePath: string, content: string, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  const existing = await lstat(filePath).catch(() => null);
  if (existing?.isSymbolicLink()) {
    await writeFile(filePath, content, { encoding: 'utf8', signal });
    return;
  }
  const mode = existing?.isFile() ? (existing.mode & 0o777) : undefined;
  const tmp = path.join(path.dirname(filePath), `.claw-tmp-${process.pid}-${Date.now()}-${++atomicWriteSeq}`);
  try {
    await writeFile(tmp, content, { encoding: 'utf8', signal, ...(mode !== undefined ? { mode } : {}) });
    try {
      await rename(tmp, filePath);
    } catch (renameError) {
      const code = (renameError as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await rm(tmp, { force: true }).catch(() => {});
        await writeFile(filePath, content, { encoding: 'utf8', signal });
        return;
      }
      throw renameError;
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export async function localPath(workspace: string, input: string): Promise<string> {
  const root = await realpath(workspace);
  const target = path.resolve(root, input);
  const relative = path.relative(root, target);
  if (relative.startsWith(`..${path.sep}`) || relative === '..' || path.isAbsolute(relative)) {
    throw new Error(`Path "${input}" is outside workspace; use a relative path inside the workspace (e.g. "file.md", not "/file.md")`);
  }
  if (relative.split(path.sep).some(isReservedPart)) throw new Error('Direct .git/.claw/.clawminions paths are not workspace artifacts');
  if (process.platform === 'win32' && relative.includes(':')) throw new Error('Alternate data stream paths are not supported');
  let current = target;
  for (;;) {
    try {
      const actual = await realpath(current);
      const rel = path.relative(root, actual);
      if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel.split(path.sep).some(isReservedPart)) throw new Error('Symlink resolves outside workspace or into .git/.claw/.clawminions');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
  return target;
}

/** Serialize concurrent writes/edits to the same resolved path while keeping different files parallel. */
export const mutationQueues = new Map<string, Promise<void>>();
export async function withFileMutationQueue<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = process.platform === 'win32' ? filePath.toLowerCase() : filePath;
  const previous = mutationQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>(resolve => { release = resolve; });
  const chained = previous.then(() => next);
  mutationQueues.set(key, chained);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (mutationQueues.get(key) === chained) mutationQueues.delete(key);
  }
}

export interface ResolvedShell {
  label: string;
  executable: string;
  args: string[];
  kind: 'bash' | 'powershell' | 'default';
}
let cachedShell: ResolvedShell | undefined;

export function pathExists(filePath: string): boolean {
  try { accessSync(filePath, constants.F_OK); return true; } catch { return false; }
}

export function resolveShell(): ResolvedShell {
  if (cachedShell) return cachedShell;
  if (process.platform !== 'win32') {
    cachedShell = { label: `${process.platform} / sh (POSIX)`, executable: '', args: [], kind: 'default' };
    return cachedShell;
  }
  // Prefer Git Bash on Windows: UTF-8 output, POSIX syntax (ls, ;, &&, multiline quotes) LLMs write naturally.
  const candidates = [
    process.env.ProgramFiles ? path.win32.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe') : '',
    process.env['ProgramFiles(x86)'] ? path.win32.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe') : '',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (pathExists(candidate)) {
      cachedShell = { label: 'win32 / Git Bash (POSIX)', executable: candidate, args: ['-c'], kind: 'bash' };
      return cachedShell;
    }
  }
  try {
    const gitShell = path.win32.normalize(execFileSync('git', ['var', 'GIT_SHELL_PATH'], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim());
    const suffix = path.win32.join('usr', 'bin', 'sh.exe');
    if (gitShell.toLowerCase().endsWith(`\\${suffix}`)) {
      const bash = path.win32.join(gitShell.slice(0, -suffix.length), 'bin', 'bash.exe');
      if (pathExists(bash)) {
        cachedShell = { label: 'win32 / Git Bash (POSIX)', executable: bash, args: ['-c'], kind: 'bash' };
        return cachedShell;
      }
    }
  } catch { /* git not available or older */ }
  for (const ps of ['pwsh.exe', 'powershell.exe']) {
    try {
      const found = execFileSync('where', [ps], { encoding: 'utf8', timeout: 3000, windowsHide: true }).trim().split(/\r?\n/)[0];
      if (found && pathExists(found)) {
        cachedShell = { label: `win32 / ${ps === 'pwsh.exe' ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell'}`, executable: found, args: ['-NoProfile', '-NonInteractive', '-Command'], kind: 'powershell' };
        return cachedShell;
      }
    } catch { /* try next */ }
  }
  cachedShell = { label: 'win32 / cmd.exe', executable: '', args: [], kind: 'default' };
  return cachedShell;
}

export function shellEnvironmentSummary(): string {
  return resolveShell().label;
}

