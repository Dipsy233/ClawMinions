import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { parseJsonc } from '../shared/jsonc.js';
import { workspaceStateDir } from '../shared/workspace-paths.js';

export const getGlobalClawDir = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CLAWMINIONS_DIR?.trim() ? resolve(env.CLAWMINIONS_DIR.trim()) : join(homedir(), '.clawminions');

export const getProjectClawDir = (workspace: string): string => workspaceStateDir(workspace);

/** Never let a project override/reset silently write through to the global layer. */
export function settingsTargetDir(dirs: { globalDir: string; projectDir: string }, scope: 'global' | 'project'): string {
  if (scope === 'global') return dirs.globalDir;
  if (scope !== 'project') throw new Error('Invalid settings scope');
  if (!relative(dirs.globalDir, dirs.projectDir)) throw new Error('Project and global settings share the same directory');
  return dirs.projectDir;
}

export {
  LEGACY_WORKSPACE_STATE_DIR,
  WORKSPACE_STATE_DIR,
  legacyWorkspaceLatestFile,
  legacyWorkspaceRunsDir,
  legacyWorkspaceStateDir,
  workspaceExperimentsDir,
  workspaceLatestFile,
  workspaceRunsDir,
  workspaceRunsIndexFile,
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

/** Write UTF-8 content atomically via temp file + rename, falling back to direct write on transient Windows locks. */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const target = resolve(filePath);
  await mkdir(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, content, 'utf8');
  try {
    await rename(tmp, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    await rm(tmp, { force: true }).catch(() => {});
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
      await writeFile(target, content, 'utf8');
      return;
    }
    throw error;
  }
}

