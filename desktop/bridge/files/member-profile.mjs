import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUN_ID_RE } from '../workspaces/workspace-host.mjs';
import { readRunEventsFile, safeResolveRunDir } from './workspace-files.mjs';

/** Local only: look beyond the bounded replay window, without collecting the entire log. */
export async function readMemberProfile(workspace, runId, minionId) {
  if (!runId || !RUN_ID_RE.test(runId) || ['.', '..', 'latest'].includes(runId)) throw new Error('Invalid run id');
  if (typeof minionId !== 'string' || !minionId.trim()) throw new Error('Invalid member id');
  const primary = safeResolveRunDir(workspace, runId);
  const runDir = existsSync(primary) ? primary : safeResolveRunDir(workspace, runId, join(workspace, '.claw', 'runs', runId));
  const [spawn] = await readRunEventsFile(runDir, runId, {
    findFirst: event => event.runId === runId && event.type === 'minion.spawn' && event.minionId === minionId,
  });
  const data = spawn?.data;
  const original = data?.initialInstructions ?? data?.instructions;
  if (typeof original === 'string') return { minionId, source: 'original', initialInstructions: original };
  if (typeof data?.instructionsPreview === 'string') {
    return { minionId, source: 'preview', initialInstructions: data.instructionsPreview };
  }

  // A state-only recording may have been reconfigured. Never present it as the original assignment.
  const unavailable = { minionId, source: 'unavailable' };
  const file = join(runDir, 'state.json');
  if (!existsSync(file)) return unavailable;
  const state = JSON.parse(await readFile(file, 'utf8'));
  if (state?.runId && state.runId !== runId) return unavailable;
  const members = state?.minions ?? state?.members ?? [];
  const member = Object.values(members).find(item => item?.id === minionId);
  return typeof member?.instructions === 'string'
    ? { minionId, source: 'current', initialInstructions: member.instructions }
    : unavailable;
}
