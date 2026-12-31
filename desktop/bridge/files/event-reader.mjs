/**
 * Stream-based, bounded JSONL run event reader shared across the Desktop Bridge.
 *
 * Uses `fs.createReadStream` + `readline` so reading or replaying `events.jsonl`
 * never loads the entire raw text buffer + `split(/\r?\n/)` line array into memory.
 * When `maxEvents` is positive, keeps a bounded ring buffer of the most recent N events.
 */
import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

export const DEFAULT_MAX_RUN_EVENTS = 25_000;

/**
 * Stream-parse `<runDir>/events.jsonl` line-by-line.
 *
 * @param {string} runDir
 * @param {{ fallbackRunId?: string; maxEvents?: number; beforeSeq?: number;
 *    filter?: (event: Record<string, unknown>) => boolean;
 *    findFirst?: (event: Record<string, unknown>) => boolean }} [options]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function readEventsFromDisk(runDir, options = {}) {
  const { fallbackRunId, maxEvents = DEFAULT_MAX_RUN_EVENTS } = options;
  const eventsPath = join(runDir, 'events.jsonl');
  if (options.beforeSeq === undefined && !existsSync(eventsPath)) return [];

  const cap = typeof maxEvents === 'number' && maxEvents > 0 ? Math.floor(maxEvents) : 0;
  const events = [];
  let head = 0;
  let lastSeq = 0;

  let stream;
  let rl;
  try {
    stream = createReadStream(eventsPath, { encoding: 'utf8' });
    rl = createInterface({ input: stream, crlfDelay: Infinity });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let item;
      try {
        item = JSON.parse(trimmed);
      } catch {
        /* ignore malformed trailing line */
        continue;
      }
      if (!item || typeof item !== 'object' || typeof item.type !== 'string' || item.ephemeral === true) continue;
      // Match the SDK's session cursor *before* filtering or dropping the oldest rows.
      // Legacy ledgers often have no on-disk seq, and resumed runs can contain jumps.
      lastSeq = Number.isSafeInteger(item.seq) && item.seq > lastSeq ? item.seq : lastSeq + 1;
      if (options.beforeSeq !== undefined && lastSeq >= options.beforeSeq) break;
      if (fallbackRunId && !item.runId) item.runId = fallbackRunId;
      item.seq = lastSeq;
      if (options.filter && !options.filter(item)) continue;
      if (options.findFirst) {
        if (options.findFirst(item)) return [item];
        continue;
      }
      if (cap > 0) {
        if (events.length < cap) {
          events.push(item);
        } else {
          events[head] = item;
          head = (head + 1) % cap;
        }
      } else {
        events.push(item);
      }
    }
  } catch (error) {
    // An unreadable page is retryable, not a successful end-of-history marker.
    if (options.beforeSeq !== undefined) throw error;
    return [];
  } finally {
    rl?.close();
    stream?.destroy();
  }

  if (cap > 0 && head > 0) {
    return [...events.slice(head), ...events.slice(0, head)];
  }
  return events;
}
