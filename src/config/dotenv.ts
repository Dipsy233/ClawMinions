import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { readWorkspaceTrust, type WorkspaceTrustOptions } from './workspace-trust.js';

// Auto-loaded .env files supply application credentials, not host configuration,
// executable lookup, or child-process startup policy. Set these in the parent process.
const DOTENV_RESERVED_HOST_KEYS = new Set([
  'CLAWMINIONS_DIR', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME',
  'PATH', 'PATHEXT', 'COMSPEC', 'SHELL', 'SYSTEMROOT', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR', 'NODE_OPTIONS', 'NODE_PATH',
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
]);

/** Load application .env values without overriding existing values or reserved host variables. */
export async function loadDotEnvFile(envPath = resolve('.env'), targetEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(envPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    throw error;
  }
  const parsed = parseEnv(raw);
  for (const [key, value] of Object.entries(parsed)) {
    if (!DOTENV_RESERVED_HOST_KEYS.has(key.toUpperCase()) && value !== undefined && targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
}

/** Production dotenv boundary: unapproved workspace/cwd files never reach the host environment. */
export async function loadTrustedDotEnvFiles(options: {
  workspace: string;
  globalDir?: string;
  cwd?: string;
  targetEnv?: NodeJS.ProcessEnv;
  workspaceTrust?: WorkspaceTrustOptions;
}): Promise<string[]> {
  const workspace = await realpath(resolve(options.workspace));
  const cwd = await realpath(resolve(options.cwd ?? process.cwd()));
  const targetEnv = options.targetEnv ?? process.env;
  const approvals = new Map<string, ReturnType<typeof readWorkspaceTrust>>();
  const approvalFor = (scope: string) => {
    let result = approvals.get(scope);
    if (!result) {
      result = readWorkspaceTrust(scope, options.workspaceTrust);
      approvals.set(scope, result);
    }
    return result;
  };
  const warnings: string[] = [];
  const sources = new Map<string, { file: string; scope: string | undefined }>();
  const candidates = [
    { file: join(workspace, '.env'), scope: workspace },
    { file: join(cwd, '.env'), scope: cwd },
    ...(options.globalDir ? [{ file: join(resolve(options.globalDir), '.env'), scope: undefined }] : []),
  ];
  for (const candidate of candidates) {
    let actualFile: string;
    try { actualFile = await realpath(candidate.file); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue;
      throw error;
    }
    // A host-selected global source wins when aliases resolve to the same file.
    // This authorizes that file only, never the surrounding workspace.
    if (!sources.has(actualFile) || candidate.scope === undefined) sources.set(actualFile, candidate);
  }
  for (const [actualFile, candidate] of sources) {
    const approval = candidate.scope ? await approvalFor(candidate.scope) : undefined;
    if (approval && !approval.trusted) {
      const action = approval.trustFile
        ? `clawminions trust --allow --workspace ${JSON.stringify(candidate.scope)}`
        : 'select the actual project directory; local approval storage must remain outside the workspace';
      warnings.push(`Skipped unapproved .env: ${candidate.file}; use parent-process credentials, a user-global .env, or ${action}.`);
      continue;
    }
    await loadDotEnvFile(actualFile, targetEnv);
  }
  return warnings;
}
