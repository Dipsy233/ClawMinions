import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import { initialView, reduce } from '../../src/presentation/view/index.js';
import type { RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

test('every accepted response exposes full prose, including tool commentary, without claiming delivery', async () => {
  const events: RuntimeEvent[] = [];
  const longReply = '最终回复'.repeat(1500);
  let step = 0;
  const context: RunnerContext = {
    minion: { id: 'worker', name: 'worker', model: 'm', instructions: 'work', capabilities: [], status: 'running', history: [] },
    history: [], messages: [], workspace: '.', signal: new AbortController().signal,
    capabilities: [], invoke: async () => ({}), emit: event => events.push(event),
  };
  const runner = new LlmRunner({ complete: async () => ({
    message: step++ === 0
      ? { role: 'assistant', content: '先检查一下', toolCalls: [{ id: 'c1', name: 'missing', arguments: '{}' }] }
      : { role: 'assistant', content: longReply },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  }) }, { maxSteps: 2, compact: { enabled: false } });
  await runner.run(context);
  const messages = events.filter(e => e.type === 'model.message');
  assert.equal(messages.length, 2);
  assert.equal(messages[0]?.data?.content, '先检查一下');
  assert.ok(messages[1]?.data?.content === longReply, 'long response must remain byte-identical');
  assert.ok(messages.every(e => !e.ephemeral && e.data?.requestId && e.minionId === 'worker'));
  assert.ok(!events.some(e => e.type === 'user.message' || e.type === 'runtime.complete'));
  const view = initialView();
  for (const e of messages) reduce(view, e);
  assert.deepEqual(view.items.map(it => [it.kind, it.from, it.to]), [
    ['private', 'worker', undefined], ['private', 'worker', undefined],
  ]);
  assert.equal(view.items[0]?.text, '先检查一下');
  assert.ok(view.items[1]?.text === longReply, 'private projection must preserve the full long response');
  assert.ok(!('deliveryOutput' in view));
  assert.notEqual(view.status, 'completed');
});

test('empty and thinking-only responses do not fabricate visible prose', async () => {
  const events: RuntimeEvent[] = [];
  const runner = new LlmRunner({ complete: async () => ({
    message: { role: 'assistant', content: '   ', reasoningContent: 'private reasoning' },
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  }) }, { maxSteps: 1 });
  await runner.run({
    minion: { id: 'worker', name: 'worker', model: 'm', instructions: 'work', capabilities: [], status: 'running', history: [] },
    history: [], messages: [], workspace: '.', signal: new AbortController().signal,
    capabilities: [], invoke: async () => ({}), emit: e => events.push(e),
  });
  assert.equal(events.filter(e => e.type === 'model.message').length, 0);
});
