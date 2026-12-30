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
 * @param {{ fallbackRunId?: string; maxEvents?: number; findFirst?: (event: Record<string, unknown>) => boolean }} [options]
 * @returns {Promise<Array<Record<string, unknown>>>}
 */
export async function readEventsFromDisk(runDir, options = {}) {
  const { fallbackRunId, maxEvents = DEFAULT_MAX_RUN_EVENTS } = options;
  const eventsPath = join(runDir, 'events.jsonl');
  if (!existsSync(eventsPath)) return [];

  const cap = typeof maxEvents === 'number' && maxEvents > 0 ? Math.floor(maxEvents) : 0;
  const events = [];
  let head = 0;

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
      if (!item || typeof item !== 'object' || typeof item.type !== 'string') continue;
      const normalized = fallbackRunId && !item.runId ? { ...item, runId: fallbackRunId } : item;
      if (options.findFirst) {
        if (options.findFirst(normalized)) return [normalized];
        continue;
      }
      if (cap > 0) {
        if (events.length < cap) {
          events.push(normalized);
        } else {
          events[head] = normalized;
          head = (head + 1) % cap;
        }
      } else {
        events.push(normalized);
      }
    }
  } catch {
    /* ignore unreadable events.jsonl */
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
