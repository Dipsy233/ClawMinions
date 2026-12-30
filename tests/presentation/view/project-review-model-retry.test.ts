import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIAdapter } from '../../../src/adapters/llm/index.js';
import type { ChatMessage, RunnerContext, RuntimeEvent } from '../../../src/core/types/index.js';
import { LlmRunner } from '../../../src/runners/llm-loop/index.js';
import { initialView, reduce } from '../../../src/presentation/view/index.js';

const frame = (delta: unknown) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`;
const sse = (text: string) => new Response(text, { headers: { 'content-type': 'text/event-stream' } });
const partial = frame({ reasoning_content: 'abandoned thought' })
  + frame({ content: 'abandoned text' })
  + frame({ tool_calls: [{ index: 0, id: 'unsafe', function: { name: 'write', arguments: 'abandoned-tool '.repeat(20) } }] })
  + frame({ tool_calls: [{ index: 0, function: { arguments: 'abandoned buffered delta' } }] });
const complete = frame({ reasoning_content: 'fresh thought' }) + frame({ content: 'fresh text' })
  + 'data: [DONE]\n\n';
function context(): RunnerContext {
  const history: ChatMessage[] = [
    { role: 'user', content: 'goal' },
    { role: 'assistant', content: 'earlier work '.repeat(1000) },
    { role: 'user', content: 'continue' },
    { role: 'assistant', content: 'retained tail' },
  ];
  return {
    minion: { id: 'a', name: 'a', model: 'm', instructions: 'work', history, capabilities: [], status: 'running' },
    history, messages: [], capabilities: [], workspace: '.', signal: new AbortController().signal,
    invoke: async () => assert.fail('partial streamed tools must never execute'), emit: () => {},
  };
}

for (const purpose of ['ordinary', 'compact'] as const) {
  test(`${purpose}: partial SSE retry discards flushed previews and pending throttled deltas`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const view = initialView();
    const events: RuntimeEvent[] = [];
    let retried!: () => void;
    const retry = new Promise<void>(resolve => { retried = resolve; });
    let startedSecond!: () => void;
    const secondStarted = new Promise<void>(resolve => { startedSecond = resolve; });
    let respond!: (response: Response) => void;
    const response = new Promise<Response>(resolve => { respond = resolve; });
    let sends = 0;
    const adapter = new OpenAIAdapter({ m: { model: 'fixture' } }, {
      maxRetries: 1, retryBaseDelayMs: 1,
      fetch: async () => {
        if (++sends === 1) return sse(partial);
        startedSecond();
        return response;
      },
    });
    const ctx = context();
    const previews: Array<{ kind: unknown; thought?: string; text?: string; tool?: string }> = [];
    let retrySeen = false;
    ctx.emit = event => {
      events.push(event);
      reduce(view, event);
      if (event.type === 'model.retry') {
        retrySeen = true;
        retried();
      } else if (event.type === 'model.delta' && retrySeen) {
        const member = view.members.a!;
        previews.push({ kind: event.data?.kind, thought: member.liveThink, text: member.liveDraft, tool: member.liveTool });
      }
    };
    const runner = new LlmRunner(adapter, { maxSteps: 1, compact: { enabled: false } });
    const pending = purpose === 'ordinary' ? runner.run(ctx) : runner.compact(ctx);
    await retry;
    const retryEvent = events.find(e => e.type === 'model.retry')!;
    const start = events.find(e => e.type === 'model.start')!;
    assert.equal(retryEvent.data?.requestId, start.data?.requestId);
    assert.equal(retryEvent.data?.purpose, purpose === 'compact' ? 'compact' : undefined);
    assert.equal(retryEvent.data?.promptCharacters, undefined, 'retry metadata must not repeat prompt accounting');
    assert.deepEqual(events.filter(e => e.type === 'model.delta').map(e => e.data?.kind), ['thinking', 'text', 'tool']);
    for (const key of ['liveThink', 'liveText', 'liveDraft', 'liveTool'] as const) assert.equal(view.members.a?.[key], undefined);
    assert.equal(view.items.some(i => i.kind === 'think' && i.callId === start.data?.requestId), false);
    const retryIndex = events.length;
    t.mock.timers.tick(75);
    await secondStarted;
    assert.equal(events.slice(retryIndex).some(e => e.type === 'model.delta'), false, 'abandoned timer cannot flush during the next attempt');
    respond(sse(complete));
    const result = await pending;
    if (purpose === 'compact') assert.equal('applied' in result && result.applied, true);
    else assert.equal('text' in result ? result.text : undefined, 'fresh text');
    assert.equal(sends, 2);
    const fresh = events.slice(retryIndex).filter(e => e.type === 'model.delta');
    assert.deepEqual(fresh.map(e => e.data?.delta), ['fresh thought', 'fresh text']);
    assert.equal(previews.find(p => p.kind === 'thinking')?.thought, 'fresh thought');
    assert.equal(previews.find(p => p.kind === 'text')?.text, 'fresh text');
    assert.equal(previews.every(p => p.tool === undefined), true);
    assert.deepEqual(view.items.filter(i => i.kind === 'think').map(i => i.text), ['fresh thought']);
    assert.equal(events.some(e => e.type === 'tool.start'), false);
  });
}

test('retry clears only its correlated unfinished reasoning item, not completed thoughts or other members', () => {
  const view = initialView();
  const event = (type: string, member: string, requestId: string, data: Record<string, unknown> = {}) =>
    reduce(view, { type, minionId: member, data: { requestId, ...data } });
  event('model.start', 'a', 'done');
  event('model.delta', 'a', 'done', { kind: 'thinking', delta: 'keep completed' });
  event('model.complete', 'a', 'done');
  event('model.start', 'b', 'peer');
  event('model.delta', 'b', 'peer', { kind: 'thinking', delta: 'keep peer' });
  event('model.start', 'a', 'retry');
  event('model.delta', 'a', 'retry', { kind: 'thinking', delta: 'discard' });
  event('model.retry', 'a', 'retry', { attempt: 1, maxRetries: 1, delayMs: 1 });
  assert.deepEqual(view.items.filter(i => i.kind === 'think').map(i => i.text), ['keep completed', 'keep peer']);
});
