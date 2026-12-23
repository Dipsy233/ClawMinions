import { open, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { JsonObject, RuntimeEvent } from '../core/types/index.js';
import { resolveRunDirectory } from '../shared/run-locator.js';

type RecordedEvent = RuntimeEvent & { runId?: string; seq?: number };

/** Normalize the entire log before truncating so hydration resumes at the correct sequence. */
export async function readEventsFromDisk(
  dir: string,
  fallbackRunId: string,
  maxEvents?: number,
): Promise<{ events: RecordedEvent[]; lastSeq: number }> {
  const file = await open(join(dir, 'events.jsonl'), 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!file) return { events: [], lastSeq: 0 };
  const limit = maxEvents === undefined ? Infinity : Math.max(0, Math.floor(maxEvents));
  const events: RecordedEvent[] = [];
  let lastSeq = 0;
  let oldest = 0;
  for await (const line of file.readLines()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let item: RecordedEvent;
    try {
      item = JSON.parse(trimmed) as RecordedEvent;
    } catch {
      continue; // A partial line must not prevent recovery of other events.
    }
    if (!item || typeof item !== 'object' || typeof item.type !== 'string' || item.ephemeral === true) continue;
    lastSeq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq > lastSeq
      ? item.seq
      : lastSeq + 1;
    if (!limit) continue;
    const event = { ...item, runId: item.runId || fallbackRunId, seq: lastSeq };
    if (events.length < limit) events.push(event);
    else {
      // Overwrite the oldest entry without shifting the entire live buffer per event.
      events[oldest] = event;
      oldest = (oldest + 1) % limit;
    }
  }
  return { events: oldest ? events.slice(oldest).concat(events.slice(0, oldest)) : events, lastSeq };
}

export async function loadHydratedState(
  target: string,
  workspace: string,
): Promise<{ state: JsonObject; fromRunId: string; directory: string }> {
  const trimmed = target.trim();
  const isBareRunId = trimmed !== 'latest' && !trimmed.includes('/') && !trimmed.includes('\\') && trimmed !== '.' && trimmed !== '..';
  const candidate = trimmed !== 'latest' && !isBareRunId ? resolve(trimmed) : undefined;
  const isFile = candidate ? (await stat(candidate).catch(() => null))?.isFile() === true : false;
  const runDir = isFile ? dirname(candidate!) : await resolveRunDirectory(trimmed, workspace);
  const stateFile = isFile ? candidate! : join(runDir, 'state.json');
  const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as JsonObject;
  return {
    state: parsed,
    fromRunId: typeof parsed.runId === 'string' ? parsed.runId : stateFile,
    directory: runDir,
  };
}

