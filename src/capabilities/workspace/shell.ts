import { spawn } from 'node:child_process';
import { killProcessTree } from '../../shared/process-tree.js';
import type { CapabilityContext } from '../../core/types/index.js';
import { CleanShellBuffer, checkAbort } from './text.js';
import { resolveShell } from './fs.js';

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
