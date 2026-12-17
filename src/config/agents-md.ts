import { readFile, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export type AgentsInstructionScope = 'global' | 'project' | 'workspace';

export interface AgentsInstructionSource {
  scope: AgentsInstructionScope;
  path: string;
  content: string;
}

export interface AgentsInstructionsResult {
  content?: string;
  sources: AgentsInstructionSource[];
}

export const AGENTS_FILENAME = 'AGENTS.md';

async function readOptionalAgentsFile(filePath: string): Promise<string | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8');
    const trimmed = raw.trim();
    return trimmed ? trimmed : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Load global (`~/.clawminions/AGENTS.md`) and project (`<workspace>/.clawminions/AGENTS.md` and `<workspace>/AGENTS.md`)
 * instructions, skipping missing or empty files (defaults to empty).
 */
export async function loadAgentsInstructions(options: {
  globalDir: string;
  projectDir?: string;
  workspace?: string;
}): Promise<AgentsInstructionsResult> {
  const candidates: Array<{ scope: AgentsInstructionScope; path: string }> = [
    { scope: 'global', path: join(options.globalDir, AGENTS_FILENAME) },
  ];
  if (options.projectDir) {
    candidates.push({ scope: 'project', path: join(options.projectDir, AGENTS_FILENAME) });
  }
  if (options.workspace) {
    candidates.push({ scope: 'workspace', path: join(options.workspace, AGENTS_FILENAME) });
  }

  const seenPaths = new Set<string>();
  const sources: AgentsInstructionSource[] = [];
  for (const candidate of candidates) {
    const canonical = await realpath(candidate.path).catch(() => resolve(candidate.path));
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const content = await readOptionalAgentsFile(candidate.path);
    if (!content) continue;
    sources.push({ scope: candidate.scope, path: candidate.path, content });
  }

  return {
    ...(sources.length ? { content: sources.map(s => `[AGENTS.md (${s.scope}: ${s.path})]\n${s.content}`).join('\n\n') } : {}),
    sources,
  };
}
