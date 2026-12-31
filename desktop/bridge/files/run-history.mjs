import { lstat, realpath } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { RUN_ID_RE } from '../workspaces/workspace-host.mjs';
import { readRunEventsFile, safeResolveRunDir } from './workspace-files.mjs';

function isChatEvent({ type, minionId, data }) {
  switch (type) {
    case 'runtime.start': return !data?.continuedFromPhase;
    case 'mailbox.send': return (data?.from ?? minionId) !== 'system';
    case 'user.message':
    case 'user.question':
    case 'user.resume':
    case 'user.notify': return true;
    default: return false;
  }
}

// Never accept a path from a client or follow a redirected ledger outside this session.
async function historyDirectory(workspace, runId) {
  const root = await realpath(workspace);
  for (const folder of ['.clawminions', '.claw']) {
    const dir = safeResolveRunDir(root, runId, join(root, folder, 'runs', runId));
    const actual = await realpath(dir).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!actual) continue;
    if (relative(dir, actual)) break;
    const file = await lstat(join(dir, 'events.jsonl'));
    if (file.isFile()) return dir;
    break;
  }
  return undefined;
}

/** Read only one chat page and one lookahead from the durable ledger. Never load state or wake a worker. */
export async function readRunHistory({ entry, workspaceKey, sessionKey, runId }, { beforeSeq, limit = 200 }) {
  if (!runId || !RUN_ID_RE.test(runId) || ['.', '..', 'latest'].includes(runId)) {
    throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
  }
  if (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1 || !Number.isSafeInteger(limit) || limit < 1) {
    throw Object.assign(new Error('Invalid history cursor or limit'), { code: 'INVALID_PARAMS', status: 400 });
  }
  const count = Math.min(limit, 500);
  let events;
  try {
    const dir = await historyDirectory(entry.workspace, runId);
    if (dir) {
      events = await readRunEventsFile(dir, runId, {
        beforeSeq,
        maxEvents: count + 1,
        filter: event => event.runId === runId && isChatEvent(event),
      });
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw Object.assign(new Error('Could not read chat history'), { code: 'HISTORY_UNAVAILABLE', status: 500 });
    }
  }
  if (!events) throw Object.assign(new Error('Unknown session history'), { code: 'RUN_NOT_FOUND', status: 404 });
  return {
    runId,
    ...(workspaceKey ? { workspaceKey } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    events: events.slice(-count),
    hasMore: events.length > count,
  };
}
