import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { CapabilityGrant, ModelRequest, RuntimeEvent, ToolCall } from '../../src/core/types/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';

const send = (id: string, sleep?: unknown, to: string | string[] = 'user'): ToolCall => ({
  id, name: 'send', arguments: JSON.stringify({ to, content: id, sleep }),
});
const stop: ToolCall = { id: 'stop', name: 'sleep', arguments: '{}' };

async function run(batches: ToolCall[][], grants: (string | CapabilityGrant)[] = ['send', 'sleep'], capabilities = createOrgCapabilities()) {
  const events: RuntimeEvent[] = [];
  const requests: ModelRequest[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 3, maxDeadlockWakeups: 0 },
    telemetry: { emit(event) { events.push(event); } },
    runner: new LlmRunner({ async complete(request) {
      const toolCalls = batches[requests.length];
      requests.push(request);
      return { message: { role: 'assistant', content: null, toolCalls },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }, { maxSteps: batches.length }),
  });
  const root = await runtime.start({ name: 'worker', model: 'test', instructions: 'work',
    capabilities: grants.map(g => typeof g === 'string' ? { name: g, delegable: false } : g) });
  const result = await runtime.run();
  assert.equal(requests.length, batches.length);
  const sendTool = requests[0]!.capabilities.find(c => c.name === 'send')!;
  const delivered = events.filter(e => e.type === 'mailbox.send' && e.minionId === root.id).map(e => e.data?.content);
  const receipts = events.filter(e => e.type === 'minion.sleep').map(e => e.data?.wakeId);
  const replies = requests[1]!.messages.filter(m => m.role === 'tool');
  return { sendTool, delivered, receipts, replies, status: result.status };
}

test('a custom host without built-in sleep cannot see or forge send.sleep but can still send normally', async () => {
  const custom = createOrgCapabilities().filter(c => c.name !== 'sleep');
  custom.push({ name: 'sleep', description: 'Custom operation', parameters: {}, execute: async () => assert.fail('not granted') });
  for (const grants of [['send'], ['send', { name: 'sleep', delegable: false, deferred: true }]]) {
    const { sendTool, delivered, receipts, replies } = await run([[send('denied', true)], [send('allowed')]], grants, custom);
    assert.equal(Object.hasOwn(sendTool.parameters.properties as object, 'sleep'), false);
    assert.match(replies[0]!.content!, /error/i);
    assert.deepEqual(delivered, ['allowed']);
    assert.deepEqual(receipts, []);
  }
});

test('a malformed sleep option or invalid multicast rejects the whole send and blocks explicit sleep', async () => {
  for (const bad of [send('bad', 'true'), send('bad', null), send('bad', true, ['user', 'missing'])]) {
    const { delivered, receipts, replies, status } = await run([[bad, stop], [send('corrected', true)]]);
    assert.deepEqual(replies.map(m => m.toolCallId), ['bad', 'stop']);
    assert.match(replies[0]!.content!, /error/i);
    assert.match(replies[1]!.content!, /send failed/);
    assert.deepEqual(delivered, ['corrected']);
    assert.deepEqual(receipts, [1]);
    assert.equal(status, 'completed');
  }
});

test('an earlier failed send blocks both forms of sleep while keeping later successful delivery', async () => {
  const { delivered, receipts, replies, status } = await run([
    [send('bad', false, 'missing'), send('other', true), stop], [send('corrected', true)],
  ]);
  assert.deepEqual(replies.map(m => m.toolCallId), ['bad', 'other', 'stop']);
  assert.match(replies[0]!.content!, /Unknown minion: missing/);
  assert.match(replies[1]!.content!, /queued/);
  assert.equal(JSON.parse(replies[1]!.content!).sleeping, false);
  assert.match(replies[2]!.content!, /send failed/);
  assert.deepEqual(delivered, ['other', 'corrected']);
  assert.deepEqual(receipts, [1]);
  assert.equal(status, 'completed');
});

test('a rejected sleep after delivery keeps the original receipt and permits a separate stop', async () => {
  const capabilities = createOrgCapabilities();
  const sleep = capabilities.find(c => c.name === 'sleep')!;
  const execute = sleep.execute;
  let attempts = 0;
  sleep.execute = async (args, ctx) => {
    if (++attempts === 1) throw new Error('stop denied');
    return execute(args, ctx);
  };
  const result = await run([[send('sent', true)], [stop]], undefined, capabilities);
  const reply = result.replies[0]!;
  const receipt = JSON.parse(reply.content!.slice(0, reply.bodyLength));
  assert.match(reply.content!.slice(reply.bodyLength), /^\n\n\[Runtime status\]\nContacts: user$/);
  assert.equal(receipt.queued, true);
  assert.equal(receipt.sleeping, false);
  assert.match(receipt.sleepError, /stop denied/);
  assert.equal(attempts, 2);
  assert.deepEqual(result.delivered, ['sent']);
  assert.deepEqual(result.receipts, [1]);
});

test('sleep is an optional boolean and both false and omission leave the wake open', async () => {
  const { sendTool, delivered, receipts, status } = await run([[send('first', false), send('second')], [stop]], ['send']);
  assert.equal((sendTool.parameters.properties as { sleep: { type: string } }).sleep.type, 'boolean');
  assert.ok(!(sendTool.parameters.required as string[]).includes('sleep'));
  assert.deepEqual(delivered, ['first', 'second']);
  assert.deepEqual(receipts, [1]);
  assert.equal(status, 'completed');
});
