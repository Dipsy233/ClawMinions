import { createHash } from 'node:crypto';
import { readFile, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { writeFileAtomic } from './paths.js';

/** Host-supplied storage override; never populate this from project configuration or .env. */
export interface WorkspaceTrustOptions {
  trustDir?: string;
}

export interface WorkspaceTrustState {
  workspace: string;
  trusted: boolean;
  trustFile: string;
}

// Capture before the backend loads project .env, including any HOME/USERPROFILE overrides.
const DEFAULT_WORKSPACE_TRUST_DIR = join(homedir(), '.clawminions', 'workspace-trust');

/** Deliberately independent of CLAWMINIONS_DIR and subsequently loaded project .env. */
export function getWorkspaceTrustDir(): string {
  return DEFAULT_WORKSPACE_TRUST_DIR;
}

async function canonicalLocation(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(await canonicalLocation(parent), basename(path));
  }
}

async function trustLocation(workspace: string, options: WorkspaceTrustOptions): Promise<Omit<WorkspaceTrustState, 'trusted'>> {
  const canonicalWorkspace = await realpath(resolve(workspace));
  if (!(await stat(canonicalWorkspace)).isDirectory()) throw new Error('Workspace must be a directory');
  const key = createHash('sha256').update(canonicalWorkspace).digest('hex');
  const trustFile = join(resolve(options.trustDir ?? getWorkspaceTrustDir()), `${key}.json`);
  const location = await canonicalLocation(trustFile);
  const fromWorkspace = relative(canonicalWorkspace, location);
  if (!fromWorkspace || (!isAbsolute(fromWorkspace) && fromWorkspace !== '..' && !fromWorkspace.startsWith(`..${sep}`))) {
    throw new Error('Workspace trust records must be stored outside the workspace. Select the actual project directory, not its home or parent directory.');
  }
  return { workspace: canonicalWorkspace, trustFile };
}

/** Missing, invalid, inaccessible, or project-local records never authorize execution. */
export async function readWorkspaceTrust(workspace: string, options: WorkspaceTrustOptions = {}): Promise<WorkspaceTrustState> {
  let location: Omit<WorkspaceTrustState, 'trusted'>;
  try {
    location = await trustLocation(workspace, options);
  } catch {
    return { workspace: resolve(workspace), trusted: false, trustFile: '' };
  }
  try {
    const record: unknown = JSON.parse(await readFile(location.trustFile, 'utf8'));
    const trusted = typeof record === 'object' && record !== null
      && (record as Record<string, unknown>).version === 1
      && (record as Record<string, unknown>).workspace === location.workspace
      && (record as Record<string, unknown>).trusted === true;
    return { ...location, trusted };
  } catch {
    return { ...location, trusted: false };
  }
}

/** Explicit local approval only. Individual records avoid cross-workspace read/modify/write races. */
export async function setWorkspaceTrust(workspace: string, trusted: boolean, options: WorkspaceTrustOptions = {}): Promise<WorkspaceTrustState> {
  const location = await trustLocation(workspace, options);
  if (trusted) {
    await writeFileAtomic(location.trustFile, `${JSON.stringify({ version: 1, workspace: location.workspace, trusted: true }, null, 2)}\n`);
  } else {
    await rm(location.trustFile, { force: true });
  }
  return { ...location, trusted };
}
