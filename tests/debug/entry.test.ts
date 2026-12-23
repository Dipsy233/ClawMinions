import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';

// Only the script's stdout/stderr and exit contract requires a process. Logic tests use the API.
test('debug script emits event JSONL followed by one result and reports invalid flags separately', async t => {
  const { workspace, configPath } = await chatEndpoint(t, res => {
    reply(res, tool('send', 'send', { to: 'user', content: 'done' }), tool('end', 'sleep'));
  });
  const invoke = (...args: string[]) => promisify(execFile)(process.execPath, [
    '--import', 'tsx', 'scripts/dev/debug.ts', '--workspace', workspace, '--config', configPath, ...args,
  ], { timeout: 15000 });
  const { stdout, stderr } = await invoke('--events', 'Deliver');
  assert.equal(stderr, '');
  const lines = stdout.trim().split('\n').map(line => JSON.parse(line));
  const result = lines.pop();
  assert.equal(result.status, 'completed');
  assert.equal(result.messages[0].content, 'done');
  assert.ok(lines.some(e => e.type === 'runtime.complete'));
  assert.ok(lines.every(e => e.runId === result.runId && !('data' in e)));
  await assert.rejects(invoke('--not-an-option'), (error: any) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(JSON.parse(error.stderr).error, /not-an-option/);
    return true;
  });
});
