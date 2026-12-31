import { randomUUID } from 'node:crypto';
import { lstat, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { renameWithRetry } from '../../platform/index.js';
import { checkAbort } from '../../shared/abort.js';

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
    await renameWithRetry(tmp, filePath, { signal });
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Serialize concurrent writes/edits to the same resolved path while keeping different files parallel. */
const mutationQueues = new Map<string, Promise<void>>();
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
