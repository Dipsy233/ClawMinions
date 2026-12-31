import { closeSync, fstatSync, ftruncateSync, openSync, readSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { RuntimeEvent } from '../../core/types/index.js';
import { isRecord } from '../../shared/guards.js';

type PersistedEvent = RuntimeEvent & { runId?: string; seq?: number; ledgerPriorUsage?: unknown };

/** Read-only recovery scan. Leave payload validation and sequence numbering to each consumer. */
export async function scanPersistedEvents(directory: string, visit: (event: PersistedEvent) => void): Promise<void> {
  const file = await open(join(directory, 'events.jsonl'), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return;
  try {
    for await (const line of file.readLines()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let item: unknown;
      try {
        item = JSON.parse(trimmed);
      } catch {
        continue; // Skip corrupt records, including a partial crash tail.
      }
      if (!isRecord(item) || typeof item.type !== 'string' || item.ephemeral === true) continue;
      visit(item as unknown as PersistedEvent);
    }
  } finally {
    await file.close();
  }
}

/** Inspect only the unterminated last record, once, when a writer actually resumes the run. */
export function prepareEventAppend(path: string): string {
  let fd: number;
  try {
    fd = openSync(path, 'r+');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
  try {
    const size = fstatSync(fd).size;
    let start = size;
    const tail: Buffer[] = [];
    while (start > 0) {
      const chunk = Buffer.allocUnsafe(Math.min(8192, start));
      start -= chunk.length;
      if (readSync(fd, chunk, 0, chunk.length, start) !== chunk.length) throw new Error(`Short read of ${path}`);
      const lf = chunk.lastIndexOf(0x0a);
      tail.push(chunk.subarray(lf + 1));
      if (lf !== -1) {
        start += lf + 1;
        break;
      }
    }
    if (start === size) return '';
    const line = Buffer.concat(tail.reverse()).toString('utf8');
    try {
      JSON.parse(line);
      return '\n'; // Complete event: append its missing delimiter together with the next event.
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      ftruncateSync(fd, start); // Only the incomplete tail; earlier bytes are immutable.
      return '';
    }
  } finally {
    closeSync(fd);
  }
}
