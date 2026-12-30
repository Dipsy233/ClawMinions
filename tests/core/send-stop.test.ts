import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { Capability, ChatMessage, RuntimeEvent, ToolCall } from '../../src/core/types/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';

const finish = (content: string, to = 'user'): ToolCall => ({
  id: content, name: 'send', arguments: JSON.stringify({ to, content, sleep: true }),
});
const team: ToolCall = { id: 'team', name: 'hire', arguments: JSON.stringify({
  stepBack: true, sharedCapabilities: ['send', 'sleep'], members: [
    { name: 'worker', model: 'm', instructions: 'send the result' },
    { name: 'waiter', model: 'm', instructions: 'report', waitFor: ['worker'], contacts: ['user'] },
  ],
}) };

async function run(batches: ToolCall[][], observe?: (event: RuntimeEvent, rt: Runtime) => void, extra: Capability[] = []) {
  const capabilities = [...createOrgCapabilities(), ...extra];
  const events: RuntimeEvent[] = [], requests: ChatMessage[][] = [];
  const runtime: Runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 3, maxTurns: 5, maxDeadlockWakeups: 0 },
    telemetry: { emit(event) { events.push(event); observe?.(event, runtime); } },
    runner: fixtureRunner({ async complete({ messages }) {
      const toolCalls = batches[requests.length];
      requests.push(messages);
      assert.ok(toolCalls, 'unexpected model request');
      return { message: { role: 'assistant', content: null, toolCalls },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }),
  });
  await runtime.start({ name: 'lead', model: 'm', instructions: 'work',
    capabilities: capabilities.map(({ name }) => ({ name, delegable: true })) });
  const result = await runtime.run();
  assert.equal(requests.length, batches.length);
  return { runtime, result, events, requests };
}

test('send with sleep ends the batch and queues racing notes for one later wake', async () => {
  const ids: string[] = [];
  const { events, requests, result } = await run([
    [finish('first'), finish('late'), { id: 'extra', name: 'sleep', arguments: '{}' }], [finish('second')],
  ], (event, rt) => {
    if (event.type === 'mailbox.send' && event.data?.content === 'first') ids.push(rt.sendFromUser('before').id);
    if (event.type === 'minion.sleep' && event.data?.wakeId === 1) ids.push(rt.sendFromUser('after').id);
  });
  assert.equal(result.status, 'completed');
  assert.equal(ids.length, 2);
  assert.deepEqual(requests[1]!.flatMap(m => m.source && ids.includes(m.source.id) ? [m.source.id] : []), ids);
  assert.deepEqual(events.filter(e => e.type === 'tool.skipped').map(e => e.data?.toolCallId), ['late', 'extra']);
  assert.deepEqual(events.filter(e => ['minion.wake', 'user.message', 'minion.sleep'].includes(e.type))
    .map(e => [e.type, e.data?.wakeId ?? e.data?.content]), [
    ['minion.wake', 1], ['user.message', 'first'], ['minion.sleep', 1],
    ['minion.wake', 2], ['user.message', 'second'], ['minion.sleep', 2],
  ]);
});

test('send with sleep delivers before settling a waiting recipient exactly once', async () => {
  const { runtime, result, events, requests } = await run([[team], [finish('answer', 'waiter')], [finish('reported')]]);
  assert.equal(result.status, 'completed');
  const worker = runtime.get('worker').id, waiter = runtime.get('waiter').id;
  const sent = events.find(e => e.type === 'mailbox.send' && e.minionId === worker)!;
  assert.equal(sent.data?.to, waiter);
  assert.equal(sent.data?.recipientStatus, 'waiting');
  const sequence = events.filter(e =>
    (e.minionId === worker && ['mailbox.send', 'minion.sleep'].includes(e.type))
    || (e.minionId === waiter && ['wait.settled', 'minion.wake'].includes(e.type)));
  assert.deepEqual(sequence.map(e => e.type), ['mailbox.send', 'minion.sleep', 'wait.settled', 'minion.wake']);
  assert.equal(events.find(e => e.type === 'minion.sleep' && e.minionId === worker)?.data?.normal, true);
  assert.deepEqual(events.find(e => e.type === 'wait.settled')?.data?.settledBy, [worker]);
  assert.equal(requests[2]!.filter(m => m.source?.id === sent.data?.messageId).length, 1);
});

test('combined send waits for concurrent reads and blocks the following read group', async () => {
  const log: string[] = [];
  const read = (id: string) => ({ id, name: 'probe', arguments: JSON.stringify({ id }) });
  const probe: Capability = {
    name: 'probe', description: 'probe', parameters: {}, readOnly: true,
    async execute({ id }) {
      log.push('start ' + id);
      await Promise.resolve();
      log.push('end ' + id);
    },
  };
  const { events, runtime } = await run([[read('a'), read('b'), finish('sent'), read('c'), read('d')]], e => {
    if ((e.type === 'mailbox.send' && e.data?.to === 'user') || e.type === 'minion.sleep') log.push(e.type);
  }, [probe]);
  assert.deepEqual(log, ['start a', 'start b', 'end a', 'end b', 'mailbox.send', 'minion.sleep']);
  assert.deepEqual(events.filter(e => e.type === 'tool.skipped').map(e => e.data?.toolCallId), ['c', 'd']);
  assert.deepEqual(runtime.get('lead').history.filter(m => m.role === 'tool').map(m => m.toolCallId), ['a', 'b', 'sent', 'c', 'd']);
});

test('cancelling at delivery preserves the mail without issuing a sleep receipt to waiters', async () => {
  const { runtime, result, events } = await run([[team], [finish('answer', 'waiter'), finish('late', 'waiter')]], (e, rt) => {
    if (e.type === 'mailbox.send' && e.data?.content === 'answer') rt.stop('cancel at delivery');
  });
  assert.equal(result.reason, 'cancel at delivery');
  const worker = runtime.get('worker').id;
  assert.deepEqual(events.filter(e => e.type === 'mailbox.send' && e.minionId === worker).map(e => e.data?.content), ['answer']);
  assert.ok(events.some(e => e.type === 'minion.wake.end' && e.minionId === worker && e.data?.normal === false));
  assert.ok(!events.some(e => e.type === 'minion.sleep' || e.type === 'wait.settled'));
});
