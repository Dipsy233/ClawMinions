import { join, resolve } from 'node:path';

/** Single project-scoped ClawMinions directory (config + runtime artifacts). */
export const WORKSPACE_STATE_DIR = '.clawminions';
/** Legacy runtime directory kept only for one-way migration and read fallbacks. */
export const LEGACY_WORKSPACE_STATE_DIR = '.claw';

export const workspaceStateDir = (workspace: string): string =>
  join(resolve(workspace), WORKSPACE_STATE_DIR);

export const legacyWorkspaceStateDir = (workspace: string): string =>
  join(resolve(workspace), LEGACY_WORKSPACE_STATE_DIR);

export const workspaceRunsDir = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'runs');

export const legacyWorkspaceRunsDir = (workspace: string): string =>
  join(legacyWorkspaceStateDir(workspace), 'runs');

export const workspaceSnapshotsDir = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'snapshots');

export const workspaceLatestFile = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'latest.json');

export const workspaceRunsIndexFile = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'runs-index.json');

export const legacyWorkspaceLatestFile = (workspace: string): string =>
  join(legacyWorkspaceStateDir(workspace), 'latest.json');

export const workspaceUiFile = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'ui.json');

export const workspaceStyleTipFile = (workspace: string): string =>
  join(workspaceStateDir(workspace), '.style-tip');

export const workspaceExperimentsDir = (workspace: string): string =>
  join(workspaceStateDir(workspace), 'experiments');
