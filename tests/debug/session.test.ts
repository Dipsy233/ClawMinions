import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { openDebugSession } from '../../src/debug/index.js';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';

async function readJson(dir: string, file: string) {
  return JSON.parse(await readFile(join(dir, file), 'utf8'));
}

async function readEvents(dir: string) {
  const text = await readFile(join(dir, 'events.jsonl'), 'utf8');
  return text.trim().split('\n').map(line => JSON.parse(line));
}

test('real file tools, model history and per-run ledger survive a cold follow-up', async t => {
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n % 2) reply(res, tool(`write-${n}`, 'write', { path: `delivery-${n}.txt`, content: `artifact ${n}` }));
    else reply(res, tool(`send-${n}`, 'send', { to: 'user', content: `Delivered ${n}.` }), tool(`sleep-${n}`, 'sleep'));
  });
  const session = await openDebugSession(options);
  const root = join(options.workspace, '.clawminions');
  let first, second;
  try {
    first = await session.run('Create the first artifact');
    second = await session.run('Create another artifact');
  } finally {
    await session.close();
  }
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.notEqual(first.runId, second.runId);
  assert.deepEqual(second.messages.map(m => m.content), ['Delivered 4.']);
  assert.equal(await readFile(join(options.workspace, 'delivery-3.txt'), 'utf8'), 'artifact 3');
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => r.model === 'provider-fixture'));
  assert.ok(requests[1]!.messages.some(m => m.role === 'tool' && m.tool_call_id === 'write-1'));
  assert.equal(requests[0]!.tools.length, 15, 'noop snapshot mode: only workspace and organization tools');
  assert.ok(requests[0]!.tools.some(t => t.function.name === 'write'));
  const { runId, runDir } = second;
  const latest = await readJson(root, 'latest.json');
  assert.match(runId, /^\d{4}-/);
  assert.equal(latest.runId, runId);
  assert.equal(latest.directory, runDir);
  assert.equal(runDir, join(root, 'runs', runId));
  const log = await readFile(join(runDir, 'run.log'), 'utf8');
  assert.match(log, /\[model\.complete\] minion-0/);
  assert.match(log, /\[tool\.complete\] minion-0 write/);
  assert.match(log, /\[user\.message\] minion-0 Delivered 4\./);
  assert.match(log, /\[runtime\.complete\]$/m);
  const state = await readJson(runDir, 'state.json');
  const summary = await readJson(runDir, 'summary.json');
  assert.equal(state.status, 'completed');
  assert.equal(state.minions.length, 1);
  assert.equal(state.runId, runId);
  assert.equal(summary.completed, true);
  assert.equal(summary.usage.totalTokens, 26);
  assert.equal(summary.toolCalls, 3);
  assert.equal(summary.byModel['arbitrary-alias'].totalTokens, 26);
  assert.equal(summary.modelRequests, 2);
  assert.equal(summary.requestsByMinion['minion-0'], 2);
  assert.ok(summary.requestBytes > 0);
  const events = await readEvents(runDir);
  assert.ok(events.some(e => e.type === 'runtime.complete'));

  const next = await openDebugSession(options);
  const resumed = await next.resume(runId, 'Refine the artifact').finally(() => next.close());
  assert.equal(resumed.status, 'completed');
  assert.equal(await readFile(join(options.workspace, 'delivery-5.txt'), 'utf8'), 'artifact 5');
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.runDir, runDir);
  assert.deepEqual(resumed.messages.map(m => m.content), ['Delivered 6.']);
  const history = requests[4]!.messages.map(m => m.content).join('\n');
  assert.match(history, /Create another artifact/);
  assert.match(history, /Refine the artifact/);
  assert.doesNotMatch(history, /Create the first artifact/);
  assert.deepEqual((await readdir(join(root, 'runs'))).sort(), [first.runId, runId].sort());
  const after = await readJson(root, 'latest.json');
  assert.equal(after.runId, runId);
  assert.equal(after.directory, runDir);
  assert.equal((await readJson(runDir, 'state.json')).runId, runId);
  const ledger = await readJson(runDir, 'summary.json');
  assert.equal(ledger.runId, runId);
  assert.equal(ledger.modelRequests, 4);
  assert.equal(ledger.usage.totalTokens, 52);
  const appended = await readEvents(runDir);
  assert.ok(appended.length > events.length);
  assert.deepEqual(appended.slice(0, events.length), events);
  assert.ok(appended.every(e => e.runId === runId));
});

test('a provider failure preserves sent mail; retry excludes prior IDs but retains equal texts', async t => {
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    const send = (id: string) => tool(id, 'send', { to: 'user', content: 'repeat' });
    if (n === 1) reply(res, send('first'));
    else if (n === 2) res.writeHead(401).end(JSON.stringify({ error: { message: 'invalid API key' } }));
    else reply(res, send('second'), send('third'), tool('end', 'sleep'));
  });
  const session = await openDebugSession(options);
  try {
    const events: string[] = [];
    const unsubscribe = session.onEvent(e => events.push(e.type));
    const failed = await session.run('Send updates');
    unsubscribe();
    assert.equal(failed.status, 'stopped');
    assert.match(failed.reason!, /runner error/);
    assert.deepEqual(failed.messages.map(m => m.content), ['repeat']);
    assert.ok(events.includes('model.error'));
    assert.ok(events.includes('runtime.stop'));
    const retry = await session.resume(failed.runId);
    assert.equal(retry.status, 'completed');
    assert.deepEqual(retry.messages.map(m => m.content), ['repeat', 'repeat']);
    assert.equal(new Set([...failed.messages, ...retry.messages].map(m => m.id)).size, 3);
    assert.equal(requests.length, 3);
    assert.ok(!events.includes('runtime.complete'), 'unsubscribed before retry');
    await assert.rejects(session.resume(retry.runId), /follow-up/);
  } finally {
    await session.close();
  }
});

test('a delegated worker receives live user mail, and delivers through its granted tools', { timeout: 15000 }, async t => {
  const pending = Promise.withResolvers<ServerResponse>();
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n === 1) reply(res, tool('delegate', 'spawn', {
      name: 'worker', instructions: 'Report back to the user', model: 'arbitrary-alias',
      contacts: ['user'], capabilities: ['send', 'sleep'], stepBack: true,
    }));
    else if (n === 2) pending.resolve(res);
    else reply(res, tool('delivery', 'send', { to: 'user', content: 'done' }), tool('sleep', 'sleep'));
  });
  const session = await openDebugSession(options);
  try {
    const turn = session.run('Delegate');
    const response = await pending.promise;
    session.send('A late detail', 'minion-1');
    reply(response, tool('update', 'send', { to: 'user', content: 'working' }));
    const result = await turn;
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.messages.map(m => [m.from, m.content]), [['minion-1', 'working'], ['minion-1', 'done']]);
    assert.deepEqual(requests[1]!.tools.map(t => t.function.name).sort(), ['send', 'sleep']);
    assert.match(JSON.stringify(requests[2]!.messages), /A late detail/);
  } finally {
    await session.close();
  }
});

test('stop and close abort in-flight model HTTP and settle before releasing the session', { timeout: 15000 }, async t => {
  const waiting = [Promise.withResolvers<ServerResponse>(), Promise.withResolvers<ServerResponse>()];
  const { requests, ...options } = await chatEndpoint(t, (res, n) => waiting[n - 1]!.resolve(res));
  const session = await openDebugSession(options);
  try {
    await assert.rejects(session.run('  '), /goal/);
    await assert.rejects(session.resume('  '), /runId/);
    const early = session.run('Stop before the first event');
    session.stop('early stop');
    assert.equal((await early).reason, 'early stop');
    assert.equal(requests.length, 0);
    const turn = session.run('Stop this');
    const first = await waiting[0]!.promise;
    const firstClosed = once(first, 'close');
    await assert.rejects(session.run('Cannot overlap'), /already running/);
    session.stop('cancel this turn');
    const stopped = await turn;
    assert.equal(stopped.status, 'stopped');
    assert.equal(stopped.reason, 'cancel this turn');
    assert.deepEqual(stopped.messages, []);
    assert.equal((await readJson(stopped.runDir, 'state.json')).status, 'stopped');
    const next = session.run('Close this');
    const second = await waiting[1]!.promise;
    const secondClosed = once(second, 'close');
    await session.close();
    assert.equal((await next).status, 'stopped');
    await assert.rejects(session.run('Already closed'), /closed/);
    await Promise.all([firstClosed, secondClosed]);
    assert.equal(requests.length, 2);
  } finally {
    await session.close();
  }
});
