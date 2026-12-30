import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import type { ModelConfig } from '../core/types/index.js';
import { readWorkspaceTrust, type WorkspaceTrustOptions } from '../config/index.js';

/** Embedded fallback prompt so standalone compiled binaries (`claw.exe` / `claw`) work without external asset files. */
export const DEFAULT_PRIME_PROMPT = `You are the orchestrator. Form a team to achieve the user's goal.
`;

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

/** Build concise per-alias routing hints from optional model descriptions and relative prices. */
export function buildModelHints(models: Record<string, ModelConfig>): Record<string, string> | undefined {
  const priced = Object.entries(models)
    .filter(([, cfg]) => typeof cfg.inputCostPerMillion === 'number' && typeof cfg.outputCostPerMillion === 'number')
    .map(([alias, cfg]) => ({ alias, total: cfg.inputCostPerMillion! + cfg.outputCostPerMillion! }))
    .filter(entry => entry.total > 0);
  const minCost = priced.length >= 2 ? Math.min(...priced.map(entry => entry.total)) : 0;
  const hints: Record<string, string> = {};
  for (const [alias, cfg] of Object.entries(models)) {
    const parts: string[] = [];
    if (cfg.description?.trim()) parts.push(cfg.description.trim());
    const hasPrice = typeof cfg.inputCostPerMillion === 'number' && typeof cfg.outputCostPerMillion === 'number';
    const inCost = cfg.inputCostPerMillion ?? 0;
    const outCost = cfg.outputCostPerMillion ?? 0;
    const total = hasPrice ? inCost + outCost : 0;
    if (minCost > 0 && total > 0) {
      const ratio = total / minCost;
      parts.push(`~${ratio >= 10 ? Math.round(ratio) : Number(ratio.toFixed(1))}x cost`);
    } else if (total > 0) {
      parts.push(`$${inCost}/$${outCost} per 1M`);
    }
    if (parts.length) hints[alias] = parts.join('; ');
  }
  return Object.keys(hints).length ? hints : undefined;
}

export async function loadPrimeInstructions(promptFile?: string): Promise<string> {
  if (promptFile) return readFile(resolve(promptFile), 'utf8');
  try {
    const bundledPath = fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
    return await readFile(bundledPath, 'utf8');
  } catch {
    return DEFAULT_PRIME_PROMPT;
  }
}

