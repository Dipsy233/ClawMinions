import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createWorkspaceCapabilities } from '../../src/capabilities/workspace/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { AttachmentRef, ChatMessage, JsonObject, ModelRequest, RuntimeEvent, ToolCall } from '../../src/core/types/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';

const image: AttachmentRef = { kind: 'workspace', id: 'pic', uri: 'pic.png', mime: 'image/png', bytes: 1, sha256: '0'.repeat(64) };
const send = (id: string, args: JsonObject): ToolCall => ({ id, name: 'send', arguments: JSON.stringify(args) });
const sleep = { id: 'end', name: 'sleep', arguments: '{}' };
const reply = (content: string | null, ...calls: ToolCall[]): ChatMessage => ({
  role: 'assistant', content, ...(calls.length ? { toolCalls: calls } : {}),
});
const rewrite = reply(null, send('rewrite', { to: 'user', content: 'rewritten' }), sleep);
type Step = ChatMessage | Error | ((request: ModelRequest) => ChatMessage);

async function fixture() {
  const events: RuntimeEvent[] = [];
  const rootSteps: Step[] = [], peerSteps: Step[] = [];
  const capabilities = [createWorkspaceCapabilities().find(c => c.name === 'read')!, ...createOrgCapabilities(undefined, { attachments: {
    inspect: async path => path === image.uri ? image : undefined,
    toDataUrl: async () => assert.fail('forwarding must not load image bytes'),
  } })];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 5, maxConcurrent: 1, maxDeadlockWakeups: 0 },
    telemetry: { emit: event => { events.push(event); } },
    touchedFiles: id => id === runtime.rootId ? ['edited.txt'] : [],
    runner: new LlmRunner({ async complete(request) {
      const step = (request.model === 'lead' ? rootSteps : peerSteps).shift();
      assert.ok(step, 'unexpected model request');
      if (step instanceof Error) throw step;
      return { message: typeof step === 'function' ? step(request) : step,
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }, { maxSteps: 8 }),
  });
  const root = await runtime.start({ name: 'lead', instructions: 'work', model: 'lead', initialMessage: 'begin',
    capabilities: capabilities.map(cap => ({ name: cap.name, delegable: true })) });
  const peer = await runtime.spawn(root.id, { name: 'peer', instructions: 'assist', model: 'peer', start: 'standby',
    capabilities: ['send', 'sleep'].map(name => ({ name, delegable: false })) });
  const error = (id: string) => String(events.find(e => e.type === 'tool.error' && e.data?.toolCallId === id)?.data?.error);
  return { runtime, events, root, peer, rootSteps, peerSteps, error };
}

test('explicit draft preserves text across new mail and aliases, with file deltas only in events', async () => {
  const { runtime, events, root, peer, rootSteps, peerSteps } = await fixture();
  const original = '  0001-023\n' + 'Q017 / Q071\n'.repeat(400) + '  \n';
  rootSteps.push({ ...reply(original), reasoningContent: 'private reasoning' }, request => {
    runtime.send(peer.id, root.id, 'interjection');
    request.beforeDispatch?.();
    assert.match(request.messages.at(-1)?.content ?? '', /interjection[\s\S]*useDraft=true/);
    assert.equal(request.messages.filter(m => m.content === original).length, 1);
    return reply('tool narration', send('forward', { to: [peer.id, 'peer', 'user'], useDraft: true, attachments: [image.uri] }),
      send('note', { to: 'peer', content: 'next' }), sleep);
  });
  peerSteps.push(reply(null, sleep));
  assert.equal((await runtime.run()).status, 'completed');
  const mail = events.filter(e => e.type === 'mailbox.send' && e.minionId === root.id).map(e => e.data!);
  assert.deepEqual(mail.map(m => m.to), [peer.id, 'user', peer.id]);
  for (const message of mail.slice(0, 2)) {
    assert.equal(message.content, original);
    assert.deepEqual(message.attachments, [image]);
  }
  assert.equal(mail[2]!.content, 'next');
  assert.deepEqual(mail.map(m => m.touchedFiles), [['edited.txt'], ['edited.txt'], undefined]);
  const history = runtime.get(root.id).history;
  assert.equal(history.filter(m => m.content === original).length, 1);
  assert.doesNotMatch(JSON.stringify(history), /Your last text was not sent/);
  assert.equal(history.find(m => m.toolCalls)?.toolCalls?.[0]?.arguments.includes('0001-023'), false);
});

test('the first forwarding attempt consumes the draft and an attempted repeat blocks same-batch sleep', async () => {
  const { runtime, events, rootSteps, error } = await fixture();
  const args = { to: 'user', useDraft: true };
  rootSteps.push(reply('once'), reply(null, send('first', args), send('second', args), sleep), reply(null, sleep));
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(error('second'), /No draft/);
  assert.equal(events.filter(e => e.type === 'tool.skipped' && e.data?.name === 'sleep').length, 1);
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['once']);
});

test('a combined draft send delivers to every recipient before sleeping and skips trailing calls', async () => {
  const { runtime, events, root, peer, rootSteps, peerSteps } = await fixture();
  const args = { to: ['user', 'peer'], useDraft: true, sleep: true };
  rootSteps.push(reply('  exact  '), request => {
    const schema = request.capabilities.find(c => c.name === 'send')!.parameters;
    assert.deepEqual(schema.required, ['to']);
    assert.equal((schema.properties as { useDraft: { type: string } }).useDraft.type, 'boolean');
    return reply(null, send('forward', args), send('late', { to: 'user', content: 'too late' }));
  });
  peerSteps.push(reply(null, sleep));
  assert.equal((await runtime.run()).status, 'completed');
  const own = events.filter(e => e.minionId === root.id);
  assert.deepEqual(own.filter(e => e.type === 'mailbox.send' || e.type === 'minion.sleep')
    .map(e => [e.type, e.data?.to, e.data?.content]), [
    ['mailbox.send', 'user', '  exact  '], ['mailbox.send', peer.id, '  exact  '], ['minion.sleep', undefined, undefined],
  ]);
  assert.deepEqual(own.filter(e => e.type === 'tool.skipped').map(e => e.data?.toolCallId), ['late']);
  const history = runtime.get(root.id).history;
  const receipt = JSON.parse(history.find(m => m.toolCallId === 'forward')!.content!);
  assert.equal(receipt.queued, true);
  assert.equal(receipt.sleeping, true);
  assert.deepEqual(JSON.parse(history.find(m => m.toolCalls)?.toolCalls?.[0]!.arguments!), args);
});

test('a rejected draft send consumes the draft even when sleep or delivery validation fails', async () => {
  const args = { to: 'user', useDraft: true, sleep: true };
  for (const [invalid, reason] of [
    [{ ...args, sleep: 'true' }, /boolean/],
    [{ ...args, content: 'ambiguous' }, /exactly one/],
    [{ ...args, attachments: ['missing.png'] }, /supported image/],
    [{ ...args, to: ['user', 'missing'] }, /Unknown minion/],
  ] as const) {
    const { runtime, events, rootSteps, error } = await fixture();
    rootSteps.push(reply('private'), reply(null, send('invalid', invalid), send('again', args), sleep), rewrite);
    assert.equal((await runtime.run()).status, 'completed');
    assert.match(error('invalid'), reason);
    assert.match(error('again'), /No draft/);
    assert.equal(events.filter(e => e.type === 'tool.skipped' && e.data?.name === 'sleep').length, 1);
    assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['rewritten']);
  }
});

test('a prior failed send blocks sleep without losing a later draft delivery or its receipt', async () => {
  const { runtime, rootSteps } = await fixture();
  rootSteps.push(reply('once'), reply(null, send('bad', { to: 'missing', content: 'other' }),
    send('forward', { to: 'user', useDraft: true, sleep: true }), sleep), request => {
    const results = request.messages.filter(m => m.role === 'tool');
    assert.deepEqual(results.map(m => m.toolCallId), ['bad', 'forward', 'end']);
    const receipt = JSON.parse(results[1]!.content!);
    assert.equal(receipt.queued, true);
    assert.equal(receipt.sleeping, false);
    assert.match(receipt.sleepError, /earlier send failed/);
    assert.match(results[2]!.content!, /send failed/);
    return reply(null, { ...sleep, id: 'done' });
  });
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['once']);
});

test('draft requires explicit true, a recipient and no second body, then permits ordinary correction', async () => {
  for (const args of [{ to: 'user' }, { to: 'user', useDraft: false }, { to: 'user', useDraft: 'true' },
    { useDraft: true }, { to: 'user', content: 'ambiguous', useDraft: true }]) {
    const { runtime, rootSteps, error } = await fixture();
    rootSteps.push(reply('private'), reply(null, send('invalid', args), sleep), rewrite);
    assert.equal((await runtime.run()).status, 'completed');
    assert.match(error('invalid'), /content|recipient/);
    assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['rewritten']);
  }
});

test('an intervening tool, empty output or truncation expires the draft', async () => {
  for (const step of [reply('narration', { name: 'members', id: 'list', arguments: '{}' }),
    reply(' '), { ...reply(null), reasoningContent: 'thinking' }, new Error('finish_reason=length')]) {
    const { runtime, rootSteps, error } = await fixture();
    rootSteps.push(reply('old'), step, reply(null, send('late', { to: 'user', useDraft: true }), sleep), rewrite);
    assert.equal((await runtime.run()).status, 'completed');
    assert.match(error('late'), /No draft/);
    assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['rewritten']);
  }
});

test('a follow-up wake cannot recover an unused draft from history', async () => {
  const { runtime, rootSteps, error } = await fixture();
  rootSteps.push(reply('old'), rewrite);
  assert.equal((await runtime.run()).status, 'completed');
  rootSteps.push(reply(null, send('stale', { to: 'user', useDraft: true }), sleep), rewrite);
  assert.equal((await runtime.continueRun('follow up')).status, 'completed');
  assert.match(error('stale'), /No draft/);
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['rewritten']);
});

test('a teammate cannot forward received text or name an unauthorized user in a draft send', async () => {
  const { runtime, events, peer, rootSteps, peerSteps, error } = await fixture();
  rootSteps.push(reply('lead only'), reply(null, send('lead-rewrite', { to: ['peer', 'user'], content: 'new wording' }), sleep));
  peerSteps.push(reply(null, send('forged', { to: 'lead', useDraft: true, draft: 'forged text' }), sleep),
    reply('peer only'), reply(null, send('forbidden', { to: ['lead', 'user'], useDraft: true }), sleep), reply(null, sleep));
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(error('forged'), /No draft/);
  assert.match(error('forbidden'), /not connected/);
  assert.equal(events.some(e => e.type === 'mailbox.send' && e.minionId === peer.id), false);
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['new wording']);
});
