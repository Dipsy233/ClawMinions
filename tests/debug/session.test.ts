import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import type { CapabilityGrant } from '../../src/core/types/index.js';
import { openDebugSession } from '../../src/debug/index.js';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';

const allTools = ['configure', 'edit', 'hire', 'ls', 'members', 'read', 'retire', 'search', 'send', 'shell', 'sleep', 'wait', 'write'];
const entryOnly = /You organize a team to complete the user's goal\.\nGive each member the contacts and capabilities it needs, so the team works as efficiently as possible and keeps itself running\.\nYou don't need to do the work yourself\. You manage the team\./;

async function readJson(dir: string, file: string) {
  return JSON.parse(await readFile(join(dir, file), 'utf8'));
}

async function readEvents(dir: string) {
  const text = await readFile(join(dir, 'events.jsonl'), 'utf8');
  return text.trim().split('\n').map(line => JSON.parse(line));
}

test('a custom promptFile keeps real file tools, history and the ledger across a cold follow-up', async t => {
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n % 2) reply(res, tool(`write-${n}`, 'write', { path: `delivery-${n}.txt`, content: `artifact ${n}` }));
    else reply(res, tool(`send-${n}`, 'send', { to: 'user', content: `Delivered ${n}.` }), tool(`sleep-${n}`, 'sleep'));
  });
  const promptFile = join(options.workspace, 'custom.txt');
  await writeFile(promptFile, 'Custom entry instructions.');
  const config = await readFile(options.configPath, 'utf8');
  await writeFile(options.configPath, JSON.stringify({ ...JSON.parse(config), promptFile }));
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
  assert.deepEqual(requests[0]!.tools.map(t => t.function.name).sort(), allTools);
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
  const grants: CapabilityGrant[] = state.minions[0].capabilities;
  assert.deepEqual(grants.filter(g => g.delegable).map(g => g.name).sort(), allTools);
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

  // Restoring under the default config must preserve the saved instructions and grants.
  await writeFile(options.configPath, config);
  const next = await openDebugSession(options);
  const resumed = await next.resume(runId, 'Refine the artifact').finally(() => next.close());
  assert.equal(resumed.status, 'completed');
  assert.equal(await readFile(join(options.workspace, 'delivery-5.txt'), 'utf8'), 'artifact 5');
  assert.equal(resumed.runId, runId);
  assert.equal(resumed.runDir, runDir);
  assert.deepEqual(resumed.messages.map(m => m.content), ['Delivered 6.']);
  assert.deepEqual(requests[4]!.tools.map(t => t.function.name).sort(), allTools);
  for (const request of [requests[0]!, requests[4]!]) {
    const prompt = request.messages.find(m => m.role === 'system')!.content!;
    assert.match(prompt, /Custom entry instructions/);
    assert.doesNotMatch(prompt, entryOnly);
    assert.doesNotMatch(prompt, /Every member has send and sleep/);
  }
  const history = requests[4]!.messages.map(m => m.content).join('\n');
  assert.match(history, /Create another artifact/);
  assert.match(history, /Refine the artifact/);
  assert.doesNotMatch(history, /Create the first artifact/);
  assert.deepEqual((await readdir(join(root, 'runs'))).sort(), [first.runId, runId].sort());
  const after = await readJson(root, 'latest.json');
  assert.equal(after.runId, runId);
  assert.equal(after.directory, runDir);
  const restored = await readJson(runDir, 'state.json');
  assert.equal(restored.runId, runId);
  assert.deepEqual(restored.minions[0].capabilities, grants);
  const ledger = await readJson(runDir, 'summary.json');
  assert.equal(ledger.runId, runId);
  assert.equal(ledger.modelRequests, 4);
  assert.equal(ledger.usage.totalTokens, 52);
  const appended = await readEvents(runDir);
  assert.ok(appended.length > events.length);
  assert.deepEqual(appended.slice(0, events.length), events);
  assert.ok(appended.every(e => e.runId === runId));
});

test('the default leader uses its tools, delegates a subset and keeps access when resuming a legacy coordination run', async t => {
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n === 1) reply(res,
      tool('read-input', 'read', { path: 'input.txt' }),
      tool('write-note', 'write', { path: 'note.txt', content: 'ready' }),
      tool('idle', 'wait'));
    else if (n === 2) reply(res,
      tool('delegate', 'hire', {
        stepBack: true, members: [
          { name: 'reader', instructions: 'Report the input to the user.', model: 'arbitrary-alias',
            contacts: ['user'], capabilities: ['read', 'wait'] },
          { name: 'peer', instructions: 'Stand by.', model: 'arbitrary-alias', start: 'standby', capabilities: ['members'] },
        ],
      }));
    else if (n === 3) reply(res, tool('input', 'read', { path: 'input.txt' }), tool('check', 'wait', { members: ['peer'] }));
    else if (n === 4) reply(res, tool('deliver', 'send', { to: 'user', content: 'sample value', sleep: true }));
    else if (n === 5) reply(res,
      tool('confirm-note', 'read', { path: 'note.txt' }),
      tool('replace', 'configure', { member: 'peer', patch: { capabilities: [] } }),
      tool('ask', 'send', { to: 'peer', content: 'Confirm', sleep: true }));
    else if (n === 6) reply(res, tool('blocked', 'send', { to: 'user', content: 'not connected', sleep: true }));
    else if (n === 7) reply(res, tool('report', 'send', { to: 'orchestrator', content: 'confirmed', sleep: true }));
    else reply(res, tool('follow-up', 'send', { to: 'user', content: 'done', sleep: true }));
  });
  await writeFile(join(options.workspace, 'input.txt'), 'sample value');
  const session = await openDebugSession(options);
  const result = await session.run('Read the input').finally(() => session.close());
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.messages.map(m => [m.from, m.content]), [['minion-1', 'sample value']]);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0]!.tools.map(t => t.function.name).sort(), allTools);
  const prompt = requests[0]!.messages.find(m => m.role === 'system')!.content!;
  assert.match(prompt, entryOnly);
  assert.ok(prompt.includes(`Delegable capabilities: ${allTools.filter(name => name !== 'sleep' && name !== 'send').join(', ')}`));
  assert.match(prompt, /Every member has send and sleep\./);
  assert.doesNotMatch(prompt, /The user is the contact|Contacts: user/);
  assert.match(requests[0]!.messages.at(-1)!.content!, /^Contacts: user$/m);
  assert.doesNotMatch(prompt, /stepBack|routine reports|sleep:true|Use wait|Use shell|Never poll|Batch independent/);
  const send = requests[0]!.tools.find(t => t.function.name === 'send')!.function;
  assert.equal(send.description, 'Send text, attachments or both to contacts.');
  assert.deepEqual(Object.keys(send.parameters.properties).sort(), ['attachments', 'content', 'sleep', 'to', 'useDraft']);
  const leadResults = requests[1]!.messages.filter(m => m.role === 'tool');
  assert.match(leadResults.find(m => m.tool_call_id === 'read-input')!.content!, /sample value/);
  assert.match(leadResults.find(m => m.tool_call_id === 'idle')!.content!, /"waiting":false/);
  assert.equal(await readFile(join(options.workspace, 'note.txt'), 'utf8'), 'ready');
  const events = await readEvents(result.runDir);
  const starts = events.filter(e => e.minionId === 'minion-0' && e.type === 'tool.start');
  assert.deepEqual(starts.map(e => e.data.name), ['read', 'write', 'wait', 'hire']);
  assert.deepEqual(requests[2]!.tools.map(t => t.function.name).sort(), ['read', 'send', 'sleep', 'wait']);
  const memberPrompt = requests[2]!.messages.find(m => m.role === 'system')!.content!;
  assert.doesNotMatch(memberPrompt, entryOnly);
  assert.doesNotMatch(memberPrompt, /The user is the contact|Contacts: user/);
  for (const request of requests.slice(2, 4)) {
    assert.match(request.messages.at(-1)!.content!, /^Contacts: user(?:,|$)/m);
  }
  assert.doesNotMatch(memberPrompt, /routine reports|Every member has/);
  const results = requests[3]!.messages.filter(m => m.role === 'tool');
  assert.match(results.find(m => m.tool_call_id === 'input')!.content!, /sample value/);
  assert.match(results.find(m => m.tool_call_id === 'check')!.content!, /"waiting":false/);

  const state = await readJson(result.runDir, 'state.json');
  assert.equal(state.minions[0].metadata?.toolView, undefined);
  state.minions[0].metadata = { ...state.minions[0].metadata, toolView: 'coordination' };
  state.minions[0].capabilities.find((g: CapabilityGrant) => g.name === 'hire').name = 'spawn';
  await writeFile(join(result.runDir, 'state.json'), JSON.stringify(state));
  const next = await openDebugSession(options);
  const resumed = await next.resume(result.runId, 'Confirm').finally(() => next.close());
  assert.equal(resumed.status, 'completed');
  assert.deepEqual(resumed.messages.map(m => [m.from, m.content]), [['minion-0', 'done']]);
  assert.deepEqual(requests[4]!.tools.map(t => t.function.name).sort(), allTools);
  assert.deepEqual(requests[5]!.tools.map(t => t.function.name).sort(), ['send', 'sleep']);
  for (const message of requests[5]!.messages) assert.doesNotMatch(message.content ?? '', /The user is the contact|^Contacts: user/m);
  assert.match(requests[6]!.messages.find(m => m.tool_call_id === 'blocked')!.content!, /not connected to/);
  assert.match(JSON.stringify(requests[7]!.messages), /confirmed/);
  assert.match(requests[7]!.messages.find(m => m.tool_call_id === 'confirm-note')!.content!, /ready/);
  const peer = (await readJson(result.runDir, 'state.json')).minions[2];
  assert.deepEqual(peer.capabilities.filter((g: CapabilityGrant) => g.name === 'send'), [{ name: 'send', delegable: false }]);
  assert.deepEqual(peer.contacts.sort(), ['minion-0', 'minion-1']);
});

test('a quiet cold follow-up neither replays the last draft delivery nor requests a reply', async t => {
  const draft = 'Line one.\n  第二行。';
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n === 1) res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: draft }, finish_reason: 'stop' }],
    }));
    else if (n === 2) reply(res, tool('forward', 'send', { to: 'user', useDraft: true, sleep: true }));
    else reply(res, tool('quiet', 'sleep'));
  });
  const session = await openDebugSession(options);
  const first = await session.run('Send a note').finally(() => session.close());
  assert.equal(first.status, 'completed');
  assert.deepEqual(first.messages.map(m => m.content), [draft]);
  assert.ok(requests[1]!.messages.at(-1)!.content!.endsWith(
    'Your last text was not sent. Use send with to and useDraft=true to forward it unchanged, or sleep if done.',
  ));

  const restored = await openDebugSession(options);
  const quiet = await restored.resume(first.runId, 'No reply needed').finally(() => restored.close());
  assert.equal(quiet.status, 'completed');
  assert.deepEqual(quiet.messages, []);
  assert.equal(quiet.output, undefined);
  assert.equal(requests.length, 3);
  assert.ok(!requests[2]!.messages.some(m => m.content?.includes('Your last text was not sent')));
  const state = await readJson(quiet.runDir, 'state.json');
  assert.equal(state.output, undefined);
  assert.equal(state.userMessages?.length ?? 0, 0);
  const events = await readEvents(quiet.runDir);
  assert.deepEqual(events.filter(e => e.type === 'runtime.complete').map(e => e.data.messageCount), [1, 0]);
  assert.ok(!events.some(e => e.type === 'runtime.deadlock'));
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

test('a worker spawned without grants receives live user mail and delivers with default send', { timeout: 15000 }, async t => {
  const pending = Promise.withResolvers<ServerResponse>();
  const { requests, ...options } = await chatEndpoint(t, (res, n) => {
    if (n === 1) reply(res, tool('delegate', 'hire', {
      members: [{ name: 'worker', instructions: 'Report back to the user', model: 'arbitrary-alias', contacts: ['user'] }],
      stepBack: true,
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
