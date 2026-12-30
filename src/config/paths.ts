import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { workspaceStateDir } from '../workspace/index.js';

export { readJsonOptional, writeFileAtomic } from '../platform/index.js';
export { isRecord } from '../shared/guards.js';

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
  workspaceUiFile,
} from '../workspace/index.js';

export const isJsonConfigFile = (name: string): boolean => {
  const lower = name.toLowerCase();
  return !name.startsWith('.') && (lower.endsWith('.json') || lower.endsWith('.jsonc'));
};

export const stripJsonConfigExt = (name: string): string =>
  name.toLowerCase().endsWith('.jsonc') ? name.slice(0, -6) : name.slice(0, -5);

