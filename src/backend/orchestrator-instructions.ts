import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/** Embedded fallback prompt so standalone compiled binaries (`claw.exe` / `claw`) work without external asset files. */
export const DEFAULT_PRIME_PROMPT = `You are the orchestrator. Form a team to achieve the user's goal.
`;

export async function loadPrimeInstructions(promptFile?: string): Promise<string> {
  if (promptFile) return readFile(resolve(promptFile), 'utf8');
  return DEFAULT_PRIME_PROMPT;
}
