import { readFile, stat } from 'node:fs/promises';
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
  const raw = await readFile(join(dir, 'events.jsonl'), 'utf8').catch(() => '');
  const events: RecordedEvent[] = [];
  let lastSeq = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let item: RecordedEvent;
    try {
      item = JSON.parse(trimmed) as RecordedEvent;
    } catch {
      continue; // A partial line must not prevent recovery of other events.
    }
    if (!item || typeof item !== 'object' || typeof item.type !== 'string') continue;
    lastSeq = typeof item.seq === 'number' && Number.isSafeInteger(item.seq) && item.seq > lastSeq
      ? item.seq
      : lastSeq + 1;
    events.push({ ...item, runId: item.runId || fallbackRunId, seq: lastSeq });
  }
  const buffered = maxEvents !== undefined && events.length > maxEvents
    ? events.slice(events.length - maxEvents)
    : events;
  return { events: buffered, lastSeq };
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

