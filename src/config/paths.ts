import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseJsonc } from '../shared/jsonc.js';
import { workspaceStateDir } from '../shared/workspace-paths.js';

export const getGlobalClawDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWMINIONS_DIR?.trim() ? resolve(env.CLAWMINIONS_DIR.trim()) : join(homedir(), '.clawminions');

export const getProjectClawDir = (workspace: string): string => workspaceStateDir(workspace);

export {
  LEGACY_WORKSPACE_STATE_DIR,
  WORKSPACE_STATE_DIR,
  legacyWorkspaceLatestFile,
  legacyWorkspaceRunsDir,
  legacyWorkspaceStateDir,
  workspaceExperimentsDir,
  workspaceLatestFile,
  workspaceRunsDir,
  workspaceSnapshotsDir,
  workspaceStateDir,
  workspaceStyleTipFile,
  workspaceUiFile,
} from '../shared/workspace-paths.js';

export const isJsonConfigFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return !name.startsWith('.') && (lower.endsWith('.json') || lower.endsWith('.jsonc'));
};

export const stripJsonConfigExt = (name: string): string =>
  name.toLowerCase().endsWith('.jsonc') ? name.slice(0, -6) : name.slice(0, -5);

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export async function readJsonOptional(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw: unknown = parseJsonc(await readFile(filePath, 'utf8'));
    if (isRecord(raw)) return raw;
  } catch { /* missing or invalid optional file */ }
  return undefined;
}

