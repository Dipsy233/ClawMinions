import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { killProcessTree } from '../../platform/index.js';
import type { CapabilityContext } from '../../core/types/index.js';
import { CleanShellBuffer, checkAbort } from './text.js';

interface ResolvedShell {
  label: string;
  executable: string;
  args: string[];
  kind: 'bash' | 'powershell' | 'default';
}
let cachedShell: ResolvedShell | undefined;

function pathExists(filePath: string): boolean {
  try { accessSync(filePath, constants.F_OK); return true; } catch { return false; }
}

function resolveShell(): ResolvedShell {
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

export interface ShellRunResult {
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  stdout: string;
  stderr: string;
  truncated: boolean;
}

export async function runShell(command: string, ctx: Pick<CapabilityContext, 'workspace' | 'signal'>, timeoutMs = 60_000, limit = 16_000): Promise<ShellRunResult> {
  checkAbort(ctx.signal);
  const resolved = resolveShell();
  return new Promise((resolve, reject) => {
    let child;
    if (resolved.kind === 'bash') {
      child = spawn(resolved.executable, [...resolved.args, command], {
        cwd: ctx.workspace, windowsHide: true, detached: process.platform !== 'win32',
        env: { ...process.env, MSYS_NO_PATHCONV: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else if (resolved.kind === 'powershell') {
      const script = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $OutputEncoding=[System.Text.Encoding]::UTF8;\n${command}`;
      child = spawn(resolved.executable, [...resolved.args, script], {
        cwd: ctx.workspace, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } else {
      child = spawn(command, {
        cwd: ctx.workspace, shell: true, windowsHide: true,
        detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
      });
    }
    const stdout = new CleanShellBuffer(limit);
    const stderr = new CleanShellBuffer(limit);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let stopping: Promise<void> | undefined;
    let fallback: NodeJS.Timeout | undefined;
    const kill = (): void => {
      if (settled || stopping) return;
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', abort);
      stopping = killProcessTree(child);
      // A descendant outside the process group can keep inherited pipes open.
      void stopping.then(() => {
        if (settled) return;
        fallback = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); finish(null); }, 2000);
        fallback.unref();
      });
    };
    const abort = (): void => { aborted = true; kill(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    const cleanup = (): void => { clearTimeout(timer); if (fallback) clearTimeout(fallback); ctx.signal.removeEventListener('abort', abort); };
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true; cleanup();
      resolve({ exitCode: code, timedOut, aborted, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated || stderr.truncated });
    };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => stdout.add(chunk));
    child.stderr.on('data', (chunk: string) => stderr.add(chunk));
    child.on('error', (error) => { if (!settled) { settled = true; cleanup(); reject(error); } });
    child.on('close', code => {
      if (stopping) void stopping.then(() => finish(code));
      else finish(code);
    });
    ctx.signal.addEventListener('abort', abort, { once: true });
    if (ctx.signal.aborted) abort();
  });
}
