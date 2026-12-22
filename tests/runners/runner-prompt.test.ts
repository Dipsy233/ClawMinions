import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner, buildStepContext, buildSystemPrompt } from '../../src/runners/llm-loop/index.js';
import type { RunnerContext } from '../../src/core/types/index.js';

const capability = (name: string) => ({ name, description: name, parameters: { type: 'object' } });

test('system prompt requires explicit messaging and sleep, not prose-based completion', () => {
  const prompt = buildSystemPrompt({
    minion: {
      id: 'm1', name: 'worker', instructions: 'Do work', model: 'test', status: 'running', history: [],
      capabilities: [{ name: 'send', delegable: false }, { name: 'wait', delegable: false }, { name: 'sleep', delegable: false }],
    },
    workspace: '/workspace',
    capabilities: [capability('send'), capability('wait'), capability('sleep')],
  });
  assert.match(prompt, /ordinary messages and assistant text do not settle a wait/);
  assert.match(prompt, /Ordinary assistant text is private to your history/);
  assert.match(prompt, /Sending a message does not end your wake/);
  assert.doesNotMatch(prompt, /reply without tool calls|unread final replies|send\(yield:true\)|settle waiters automatically/);
});

test('sleep ends a wake after its tool result and skips later calls in the batch', async () => {
  let requests = 0;
  const calls: string[] = [];
  let sleeping = false;
  const runner = new LlmRunner({
    complete: async () => {
      requests++;
      return {
        message: {
          role: 'assistant', content: 'Finished.',
          toolCalls: [
            { id: 'sleep-1', name: 'sleep', arguments: '{}' },
            { id: 'after-sleep', name: 'send', arguments: '{"to":"peer","content":"must not run"}' },
          ],
        },
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      };
    },
  });
  const context: RunnerContext = {
    minion: {
      id: 'm1', name: 'worker', instructions: 'Do work', model: 'test', status: 'running', history: [],
      capabilities: [{ name: 'sleep', delegable: false }, { name: 'send', delegable: false }],
    },
    messages: [], history: [], capabilities: [capability('sleep'), capability('send')],
    workspace: '/workspace', signal: new AbortController().signal,
    invoke: async name => {
      calls.push(name);
      if (name === 'sleep') sleeping = true;
      return name === 'sleep' ? { sleeping: true, wakeId: 1 } : { sent: true };
    },
    sleepRequested: () => sleeping,
    emit: () => {},
  };
  const result = await runner.run(context);
  assert.equal(requests, 1, 'no subsequent model request after sleep');
  assert.deepEqual(calls, ['sleep'], 'no trailing tool side effect after sleep');
  assert.equal(result.sleepRequested, true);
  assert.deepEqual(result.history?.filter(message => message.role === 'tool').map(message => message.toolCallId), ['sleep-1', 'after-sleep']);
  assert.match(result.history?.find(message => message.toolCallId === 'after-sleep')?.content ?? '', /skipped/);
});

test('messages drained after a tool batch appear before the next model request', async () => {
  let requests = 0;
  let drained = false;
  const requestMessages: string[][] = [];
  const runner = new LlmRunner({
    complete: async ({ messages }) => {
      requests++;
      requestMessages.push(messages.map(message => message.content ?? ''));
      if (requests === 1) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'read-1', name: 'read', arguments: '{}' }] },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        };
      }
      return { message: { role: 'assistant', content: 'done' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
  });
  const ctx: RunnerContext = {
    ...{
      minion: {
        id: 'm1', name: 'worker', instructions: 'Do work', model: 'test', status: 'running', history: [],
        capabilities: [{ name: 'read', delegable: false }],
      },
      messages: [], history: [], capabilities: [capability('read')], workspace: '/workspace',
      signal: new AbortController().signal,
      invoke: async () => ({ ok: true }), emit: () => {},
    },
    drainMessages: () => {
      if (requests === 0 || drained) return [];
      drained = true;
      return [{ id: 'msg-1', from: 'peer', content: 'new update', createdAt: Date.now() }];
    },
  };
  await runner.run(ctx);
  assert.equal(requests, 2);
  assert.ok(requestMessages[1]?.some(content => content.includes('[From: peer]\nnew update')),
    'message arriving after request #1 is included in request #2');
});

test('step context does not instruct natural-text acknowledgements or implicit yielding', () => {
  const text = buildStepContext({ capabilities: [capability('send')], awaitedBy: () => ['peer'] }, { step: 9, maxSteps: 10 });
  assert.equal(text, undefined);
});
