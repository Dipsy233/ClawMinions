import { readFile } from 'node:fs/promises';
import { isRecord } from '../shared/guards.js';
import { parseJsonc } from '../shared/jsonc.js';

export async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (isRecord(raw)) return raw;
  } catch { /* missing or invalid optional file */ }
  return undefined;
}
