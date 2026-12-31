import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Retry only the rename on Windows sharing violations. Callers own staging and cleanup. */
export async function renameWithRetry(
  source: string, target: string, { signal, initialDelayMs = 10 }: { signal?: AbortSignal; initialDelayMs?: number } = {},
): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      await rename(source, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== 'win32' || attempt >= 4
        || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
      await delay(initialDelayMs * 2 ** attempt, undefined, { signal });
    }
  }
}

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const target = resolve(filePath);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.claw-${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx');
  try {
    try {
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    await renameWithRetry(tmp, target);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}
