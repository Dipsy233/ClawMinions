import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';

export const oidPattern = /^[a-f0-9]{40,64}$/;
export const MAX_GIT_STDOUT_CHARS = 16 * 1024 * 1024;
let restoreTmpSeq = 0;

export function cleanGitEnv(index?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Ignore inherited Git routing overrides: the supplied workspace owns this adapter.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  return env;
}

/** Uses only a private index. No checkout/reset/add/commit touches the real index. */
export async function git(
  workspace: string,
  args: string[],
  options: { index?: string; input?: Buffer | string; signal?: AbortSignal } = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: workspace, env: cleanGitEnv(options.index), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let error = ''; let settled = false;
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      child.kill('SIGKILL');
      reject(err);
    };
    const onAbort = (): void => fail(options.signal?.reason ?? new Error('Aborted'));
    const timer = setTimeout(() => fail(new Error('Git snapshot operation timed out')), 30000);
    const cleanup = (): void => { clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (out.length + chunk.length > MAX_GIT_STDOUT_CHARS) fail(new Error('Unexpectedly large Git response'));
      else out += chunk;
    });
    child.stderr.on('data', (chunk: string) => { error = (error + chunk).slice(-8192); });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve(out.trim());
      else reject(new Error(`git ${args[0]} failed: ${error.trim()}`));
    });
    child.stdin.on('error', () => { /* exit handler reports Git errors */ });
    child.stdin.end(options.input);
  });
}

/** Stream a raw Git blob to a sibling temp file while verifying its SHA-256 before atomic rename. */
export async function writeGitBlobToFile(workspace: string, oid: string, dest: string, expectedHash: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const tmp = path.join(path.dirname(dest), `.claw-tmp-${process.pid}-${Date.now()}-${++restoreTmpSeq}`);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('git', ['cat-file', 'blob', oid], { cwd: workspace, env: cleanGitEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const hash = createHash('sha256');
      const writer = createWriteStream(tmp);
      let stderr = '';
      let settled = false;
      let exitCode: number | null = null;
      let writerClosed = false;
      const cleanup = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill('SIGKILL');
        writer.destroy();
        reject(err);
      };
      const maybeFinish = (): void => {
        if (settled || exitCode === null || !writerClosed) return;
        settled = true;
        cleanup();
        if (exitCode !== 0) {
          reject(new Error(`git cat-file failed: ${stderr.trim()}`));
          return;
        }
        const digest = hash.digest('hex');
        if (digest !== expectedHash) {
          reject(new Error(`Snapshot git blob hash mismatch for ${dest}`));
          return;
        }
        resolve();
      };
      const onAbort = (): void => fail(signal?.reason ?? new Error('Aborted'));
      const timer = setTimeout(() => fail(new Error('Git snapshot blob restore timed out')), 30000);
      signal?.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => { hash.update(chunk); });
      child.stdout.pipe(writer);
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
      child.on('error', fail);
      writer.on('error', fail);
      writer.on('close', () => { writerClosed = true; maybeFinish(); });
      child.on('close', (code) => { exitCode = code ?? 1; maybeFinish(); });
    });
    try {
      await rename(tmp, dest);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException | undefined)?.code;
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        await copyFile(tmp, dest);
        await rm(tmp, { force: true }).catch(() => {});
        return;
      }
      throw renameErr;
    }
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

