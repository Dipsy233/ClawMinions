import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';
import { openDebugSession } from '../../src/debug/index.js';
import { main } from '../../src/cli/index.js';

test('replacement CLI restores a historical running run as stopped and resumes the next input', { timeout: 15000 }, async t => {
  const { workspace, configPath, requests } = await chatEndpoint(t, (res, n) => {
    reply(res, tool(`send-${n}`, 'send', { to: 'user', content: 'Delivered' }), tool(`sleep-${n}`, 'sleep'));
  });
  const session = await openDebugSession({ workspace, configPath });
  const first = await session.run('Initial goal').finally(() => session.close());
  assert.equal(first.status, 'completed');
  const runsDir = join(workspace, '.clawminions', 'runs');
  const stateFile = join(first.runDir, 'state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  state.status = 'running'; // Snapshot left behind by a killed bridge.
  await writeFile(stateFile, JSON.stringify(state));
  const originalRunId = state.runId;
  assert.equal(await main(['--config', configPath, '--workspace', workspace], {
    isTTY: true,
    tui: async bridge => {
      assert.throws(() => bridge.sendFromUser('must not disappear'), /No active session/);
      const snapshots: Record<string, unknown>[] = [];
      const unsubscribe = bridge.onState(snapshot => { snapshots.push(snapshot); });
      await bridge.switchSessionToRun!(stateFile);
      assert.equal(snapshots.at(-1)?.runId, originalRunId);
      assert.equal(snapshots.at(-1)?.status, 'stopped', 'snapshot is delivered before switch RPC resolves');
      assert.throws(() => bridge.sendFromUser('still deferred'), /No active session/);
      await bridge.continueRun('Follow-up after reconnect');
      unsubscribe();
    },
  }), 0);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1].messages), /Follow-up after reconnect/);
  assert.deepEqual(await readdir(runsDir), [first.runId], 'resume must not create a new run');
});
