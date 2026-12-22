import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../../src/cli/index.js';

test('replacement CLI restores a historical running run as stopped and resumes the next input', { timeout: 15000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-reconnect-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'done-' + requests.length, type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Delivered' }) } }, { id: 'sleep-' + requests.length, type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = join(workspace, 'config.json');
  await writeFile(config, JSON.stringify({ defaultModel: 'fixture', models: { fixture: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false } } }));
  assert.equal(await main(['--config', config, '--workspace', workspace, 'Initial goal'], { isTTY: false }), 0);
  const runsDir = join(workspace, '.clawminions', 'runs');
  const [directory] = await readdir(runsDir);
  const stateFile = join(runsDir, directory!, 'state.json');
  const state = JSON.parse(await readFile(stateFile, 'utf8'));
  state.status = 'running'; // Snapshot left behind by a killed bridge.
  await writeFile(stateFile, JSON.stringify(state));
  const originalRunId = state.runId;
  assert.equal(await main(['--config', config, '--workspace', workspace], {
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
  assert.deepEqual(await readdir(runsDir), [directory], 'resume must not create a new run');
});
