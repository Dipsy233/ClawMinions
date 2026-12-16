import { readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { JsonObject } from '../core/types/index.js';
import { resolveRunDirectory } from './trace.js';

export async function loadHydratedState(
  target: string,
  workspace: string,
): Promise<{ state: JsonObject; fromRunId: string; directory: string }> {
  const candidate = target !== 'latest' ? resolve(target) : undefined;
  const isFile = candidate ? (await stat(candidate).catch(() => null))?.isFile() === true : false;
  const runDir = isFile ? dirname(candidate!) : await resolveRunDirectory(target, workspace);
  const stateFile = isFile ? candidate! : join(runDir, 'state.json');
  const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as JsonObject;
  return {
    state: parsed,
    fromRunId: typeof parsed.runId === 'string' ? parsed.runId : stateFile,
    directory: runDir,
  }
};

