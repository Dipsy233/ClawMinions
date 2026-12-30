import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isRecord } from '../shared/guards.js';
import { parseJsonc } from '../shared/jsonc.js';

export async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (isRecord(raw)) return raw;
  } catch { /* missing or invalid optional file */ }
  return undefined;
}

/** Retry transient Windows sharing violations without ever truncating the destination. */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const target = resolve(filePath);
  const dir = dirname(target);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.claw-${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx');
  let committed = false;
  try {
    try {
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, target);
        committed = true;
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== 'win32' || attempt >= 4
          || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally {
    if (!committed) await rm(tmp, { force: true }).catch(() => {});
  }
}
