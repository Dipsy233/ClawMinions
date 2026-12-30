import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import {
  checkAbort,
} from '../../shared/abort.js';

export { localPath, resolveLocalPath } from '../../workspace/index.js';
/** Never fall back to truncating the destination on a sharing violation. */
export async function atomicWriteUtf8(filePath: string, content: string, signal: AbortSignal): Promise<void> {
  checkAbort(signal);
  const existing = await lstat(filePath).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (existing?.isSymbolicLink()) throw new Error('Cannot write an unresolved symlink; check its target first.');
  const mode = existing?.isFile() ? (existing.mode & 0o777) : undefined;
  const tmp = path.join(path.dirname(filePath), `.claw-tmp-${randomUUID()}`);
  const handle = await open(tmp, 'wx', mode);
  try {
    try {
      await handle.writeFile(content, { encoding: 'utf8', signal });
      if (mode !== undefined && process.platform !== 'win32') await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      checkAbort(signal);
      try {
        await rename(tmp, filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
        await delay(10 * 2 ** attempt, undefined, { signal });
      }
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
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

