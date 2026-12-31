import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Embedded fallback prompt so standalone compiled binaries (`claw.exe` / `claw`) work without external asset files. */
export const DEFAULT_PRIME_PROMPT = `You organize a team to complete the user's goal.
Give each member the contacts and capabilities it needs, so the team works as efficiently as possible and keeps itself running.
You don't need to do the work yourself. You manage the team.
`;

export async function loadPrimeInstructions(promptFile?: string): Promise<string> {
  if (promptFile) return readFile(resolve(promptFile), 'utf8');
  return DEFAULT_PRIME_PROMPT;
}
