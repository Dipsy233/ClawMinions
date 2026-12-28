import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

export const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export const MAX_GIT_STDOUT_CHARS = 16 * 1024 * 1024;

export function cleanGitEnv(index?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  // Ignore inherited Git routing overrides: the supplied workspace owns this adapter.
  for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  if (index) env.GIT_INDEX_FILE = index;
  return env;
}

type GitOptions = { index?: string; input?: Buffer | string; signal?: AbortSignal };

/** Reap the process before callers remove a private index or a blob staging directory. */
async function runGit<T>(workspace: string, args: string[], options: GitOptions, consume: (stdout: Readable) => Promise<T>): Promise<T> {
  const { signal } = options;
  signal?.throwIfAborted();
  const child = spawn('git', args, { cwd: workspace, env: cleanGitEnv(options.index), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  let failure: unknown;
  let stderr = '';
  const stop = (reason: unknown): void => {
    if (failure !== undefined) return;
    failure = reason;
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    child.stdout.destroy();
  };
  const onAbort = (): void => stop(signal?.reason ?? new Error('Aborted'));
  const timer = setTimeout(() => stop(new Error('Git snapshot operation timed out')), 30000);
  signal?.addEventListener('abort', onAbort, { once: true });
  child.on('error', stop);
  child.stderr.on('error', stop);
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-8192); });
  child.stdin.on('error', () => { /* exit handler reports Git errors */ });
  try {
    child.stdin.end(options.input);
    const output = await consume(child.stdout);
    const code = await closed;
    if (failure !== undefined) throw failure;
    if (code !== 0) throw new Error(`git ${args[0]} failed: ${stderr.trim()}`);
    return output;
  } catch (error) {
    stop(error);
    await closed;
    throw failure;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Uses only a private index. No checkout/reset/add/commit touches the real index. */
export async function git(workspace: string, args: string[], options: GitOptions = {}): Promise<string> {
  return runGit(workspace, args, options, async stdout => {
    stdout.setEncoding('utf8');
    let out = '';
    for await (const chunk of stdout) {
      if (out.length + chunk.length > MAX_GIT_STDOUT_CHARS) throw new Error('Unexpectedly large Git response');
      out += chunk;
    }
    return out.trim();
  });
}

/** Read each distinct raw blob once. The batch format is header LF, exactly size bytes, LF. */
export async function gitBlobHashes(
  workspace: string, oids: Iterable<string>, signal?: AbortSignal, stage?: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const unique = new Set(oids);
  const hashes = new Map<string, string>();
  if (!unique.size) return hashes;
  const input = `${[...unique].join('\n')}\n`;
  return runGit(workspace, ['--no-replace-objects', 'cat-file', '--batch'], { input, signal }, async stdout => {
    const chunks = stdout[Symbol.asyncIterator]();
    const corrupt = () => new Error('Snapshot git blob is missing or corrupt');
    let bytes: Buffer = Buffer.alloc(0);
    const refill = async (): Promise<void> => {
      const chunk = await chunks.next();
      if (chunk.done) throw corrupt();
      bytes = chunk.value;
    };
    for (const oid of unique) {
      signal?.throwIfAborted();
      let header = '';
      for (;;) {
        if (!bytes.length) await refill();
        const nl = bytes.indexOf(10);
        header += bytes.toString('ascii', 0, nl < 0 ? bytes.length : nl);
        if (header.length > 128) throw corrupt();
        bytes = bytes.subarray(nl < 0 ? bytes.length : nl + 1);
        if (nl >= 0) break;
      }
      const match = /^([a-f0-9]+) blob (\d+)$/.exec(header);
      if (!match || match[1] !== oid) throw corrupt();
      let size = Number(match[2]);
      if (!Number.isSafeInteger(size)) throw corrupt();
      const hash = createHash('sha256');
      const destination = stage?.get(oid);
      const file = destination ? await open(destination, 'wx', 0o600) : undefined;
      try {
        while (size > 0) {
          if (!bytes.length) await refill();
          const part = bytes.subarray(0, size);
          hash.update(part);
          if (file) await file.writeFile(part);
          bytes = bytes.subarray(part.length);
          size -= part.length;
        }
      } finally {
        await file?.close();
      }
      if (!bytes.length) await refill();
      if (bytes[0] !== 10) throw corrupt();
      bytes = bytes.subarray(1);
      hashes.set(oid, hash.digest('hex'));
    }
    if (bytes.length || !(await chunks.next()).done) throw corrupt();
    return hashes;
  });
}

/** Publish a verified file via a sibling temp; never truncate a locked or busy destination. */
export async function replaceSnapshotFile(source: string, dest: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const tmp = path.join(path.dirname(dest), `.claw-tmp-${randomUUID()}`);
  let published = false;
  try {
    await copyFile(source, tmp, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      try {
        await rename(tmp, dest);
        published = true;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 4 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
        await delay(20 * 2 ** attempt, undefined, { signal });
      }
    }
  } finally {
    if (!published) await rm(tmp, { force: true });
  }
}
