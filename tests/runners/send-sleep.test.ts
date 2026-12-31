import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { ChatMessage, RuntimeEvent, ToolCall } from '../../src/core/types/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';

const send = (id: string, to: string | string[] = 'user'): ToolCall => ({
  id, name: 'send', arguments: JSON.stringify({ to, content: id }),
});
const sleep = (id: string): ToolCall => ({ id, name: 'sleep', arguments: '{}' });

async function run(batches: ToolCall[][], options: {
  grants?: string[];
  observe?: (event: RuntimeEvent, runtime: Runtime) => void;
} = {}) {
  const events: RuntimeEvent[] = [];
  const requests: ChatMessage[][] = [];
  const runtime: Runtime = new Runtime({
    workspace: '.', capabilities: createOrgCapabilities(), limits: { maxTurns: 3, maxDeadlockWakeups: 0 },
    telemetry: { emit(event) { events.push(event); options.observe?.(event, runtime); } },
    runner: new LlmRunner({ async complete({ messages }) {
      requests.push(messages);
      return {
        message: { role: 'assistant', content: null, toolCalls: batches[requests.length - 1] },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    } }, { maxSteps: 3 }),
  });
  const root = await runtime.start({ name: 'worker', model: 'test', instructions: 'work',
    capabilities: (options.grants ?? ['send', 'sleep']).map(name => ({ name, delegable: false })) });
  const result = await runtime.run();
  const delivered = events.filter(e => e.type === 'mailbox.send' && e.minionId === root.id).map(e => e.data?.content);
  return { events, requests, delivered, status: result.status };
}

test('send then sleep delivers once and ends the wake without another request', async () => {
  const { events, requests, delivered, status } = await run([[send('answer'), sleep('end')]]);
  assert.equal(status, 'completed');
  assert.equal(requests.length, 1);
  assert.deepEqual(delivered, ['answer']);
  assert.deepEqual(events.filter(e => e.type === 'tool.complete').map(e => e.data?.name), ['send', 'sleep']);
  assert.equal(events.filter(e => e.type === 'minion.sleep').length, 1);
});

test('failed multicast blocks every later sleep in the batch and preserves successful sends across correction', async () => {
  const { events, requests, delivered, status } = await run([
    [send('bad', ['user', 'missing']), send('other'), sleep('stop'), sleep('again')],
    [send('corrected'), sleep('end')],
  ]);
  assert.equal(status, 'completed');
  assert.equal(requests.length, 2);
  const results = requests[1]!.filter(m => m.role === 'tool');
  assert.deepEqual(results.map(m => m.toolCallId), ['bad', 'other', 'stop', 'again']);
  assert.match(results[0]!.content!, /Unknown minion: missing/);
  assert.match(results[1]!.content!, /queued/);
  for (const skipped of results.slice(2)) assert.match(skipped.content!, /send failed/);
  assert.deepEqual(events.filter(e => e.type === 'tool.skipped').map(e => e.data?.toolCallId), ['stop', 'again']);
  assert.deepEqual(events.filter(e => e.type === 'minion.wake').map(e => e.data?.wakeId), [1]);
  assert.deepEqual(delivered, ['other', 'corrected']);
});

test('argument and grant errors also prevent same-response sleep', async () => {
  for (const [call, grants, reason] of [
    [{ ...send('bad'), arguments: '[]' }, ['send', 'sleep'], /JSON object/],
    [send('denied'), ['sleep'], /not granted/],
  ] as const) {
    const { requests, delivered, events } = await run([[call, sleep('blocked')], [sleep('end')]], { grants: [...grants] });
    assert.equal(requests.length, 2);
    assert.match(requests[1]!.find(m => m.toolCallId === call.id)!.content!, reason);
    assert.deepEqual(delivered, []);
    assert.deepEqual(events.filter(e => e.type === 'tool.complete').map(e => e.data?.toolCallId), ['end']);
  }
});

test('mail just before and after sleep stays queued for one non-reentrant wake', async () => {
  const ids: string[] = [];
  const { requests, events, delivered, status } = await run([
    [send('first'), sleep('pause')], [send('second'), sleep('end')],
  ], { observe(event, runtime) {
    if (event.type === 'tool.complete' && event.data?.toolCallId === 'first') ids.push(runtime.sendFromUser('before').id);
    if (event.type === 'minion.sleep' && event.data?.wakeId === 1) ids.push(runtime.sendFromUser('after').id);
  } });
  assert.equal(status, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(ids.length, 2);
  assert.deepEqual(requests[1]!.flatMap(m => m.source && ids.includes(m.source.id) ? [m.source.id] : []), ids);
  assert.deepEqual(events.filter(e => ['minion.wake', 'minion.sleep'].includes(e.type)).map(e => [e.type, e.data?.wakeId]), [
    ['minion.wake', 1], ['minion.sleep', 1], ['minion.wake', 2], ['minion.sleep', 2],
  ]);
  assert.deepEqual(delivered, ['first', 'second']);
});

test('a failed send skips same-response wait and aliases so the model can correct the delivery', async () => {
  const { events, requests, delivered, status } = await run([
    [send('bad', 'missing'), ...['wait', 'org.wait', 'org__wait'].map(name => ({ name, id: name, arguments: '{}' }))],
    [send('corrected'), sleep('end')],
  ], { grants: ['send', 'sleep', 'wait'] });
  assert.equal(status, 'completed');
  assert.equal(requests.length, 2);
  assert.deepEqual(delivered, ['corrected']);
  assert.deepEqual(events.filter(e => e.type === 'tool.skipped').map(e => e.data?.name), ['wait', 'org.wait', 'org__wait']);
});
