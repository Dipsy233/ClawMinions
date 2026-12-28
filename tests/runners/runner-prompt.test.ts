import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner, buildStepContext, buildSystemPrompt } from '../../src/runners/llm-loop/index.js';
import type { RunnerContext } from '../../src/core/types/index.js';

const capability = (name: string) => ({ name, description: name, parameters: { type: 'object' } });

test('members honor agreed replies and can end the wake with or without a final message', () => {
  const prompt = buildSystemPrompt({
    minion: {
      id: 'm1', parentId: 'm0', name: 'worker', instructions: 'Do work', model: 'test', status: 'running', history: [],
      capabilities: [{ name: 'send', delegable: false }, { name: 'wait', delegable: false }, { name: 'sleep', delegable: false }],
    },
    workspace: '/workspace',
    capabilities: [capability('send'), capability('wait'), capability('sleep')],
  });
  assert.match(prompt, /ordinary messages and assistant text do not settle a wait/);
  assert.match(prompt, /Ordinary assistant text is private to your history/);
  assert.match(prompt, /Only send delivers a message.*Choose the recipient explicitly/);
  assert.match(prompt, /Send as needed.*always honor agreed replies/);
  assert.match(prompt, /blockers or failures.*Skip routine reports to your manager unless requested/);
  assert.match(prompt, /plain send leaves this wake open for more work/);
  assert.match(prompt, /When done, prefer a final send\(.*sleep:true.*after successful delivery/);
  assert.match(prompt, /or call sleep\(\) if no message is due/);
  assert.doesNotMatch(prompt, /User contact:|to: "user"/);
  assert.doesNotMatch(prompt, /reply without tool calls|unread final replies|send\(yield:true\)|settle waiters automatically/);
});

test('prompts distinguish built-in sleep from capabilities a manager needs to grant', () => {
  const prompt = (delegable?: boolean) => {
    const capabilities = [{ name: 'spawn', delegable: true }, { name: 'send', delegable: true }];
    if (delegable !== undefined) capabilities.push({ name: 'sleep', delegable });
    return buildSystemPrompt({
      minion: { id: 'm1', name: 'worker', instructions: 'work', model: 'test', status: 'running', history: [], capabilities },
      workspace: '/workspace', capabilities: capabilities.map(grant => grant.name === 'sleep'
        ? { ...capability('sleep'), builtinSleep: true } : capability(grant.name)),
    });
  };
  assert.doesNotMatch(prompt(), /\bsleep\b|Use wait/);
  for (const delegable of [false, true]) {
    assert.match(prompt(delegable), /sleep:true.*call sleep\(\)/);
    assert.match(prompt(delegable), /Every member already has sleep/);
    assert.doesNotMatch(prompt(delegable), /Grant sleep|Delegable capabilities:.*sleep|reports to your manager/);
  }
});

test('prompt does not equate local messaging, skill or deferred tool access with delegation', () => {
  const prompt = (delegable: boolean, contacts = ['user']) => buildSystemPrompt({
    minion: {
      id: 'm1', name: 'worker', instructions: 'work', model: 'test', status: 'running', history: [], contacts,
      capabilities: ['spawn', 'skill', 'send', 'remote'].map(name => ({ name, delegable, deferred: name === 'remote' })),
    },
    workspace: '.', capabilities: ['spawn', 'skill', 'send'].map(capability),
    availableSkills: [{ name: 'local', description: 'local skill' }],
    deferredBundles: [{ bundle: 'remote', count: 1, tools: ['remote'] }],
  });
  assert.match(prompt(false), /User contact:/);
  assert.doesNotMatch(prompt(false), /[Ss]hare "user"|delegate skill|delegate "bundle:|activate_tools/);
  assert.doesNotMatch(prompt(true, []), /[Ss]hare "user"|User contact:/);
  assert.match(prompt(true), /You can share "user" via contacts/);
  assert.match(prompt(true), /delegate skill/);
  assert.match(prompt(true), /delegate "bundle:/);
  assert.doesNotMatch(prompt(true), / or connect,/);
});

test('a manager with built-in send can share a user contact without delegating send', () => {
  const grants = ['spawn', 'connect', 'send'].map(name => ({ name, delegable: false }));
  const prompt = (contacts: string[]) => buildSystemPrompt({
    minion: { id: 'm1', parentId: 'm0', name: 'manager', instructions: 'work', model: 'test',
      status: 'running', history: [], capabilities: grants, contacts },
    workspace: '.', capabilities: [capability('spawn'), capability('connect'), { ...capability('send'), builtinSend: true }],
  });
  assert.match(prompt(['user']), /You can share "user" via contacts: \["user"\] or connect\./);
  assert.doesNotMatch(prompt(['user']), /Delegable capabilities:.*send/);
  assert.doesNotMatch(prompt([]), /share "user"|User contact:/);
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
  }, { maxSteps: 2 });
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
  }, { maxSteps: 2 });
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
      return [{ id: 'msg-1', from: 'peer', to: 'm1', content: 'new update', timestamp: new Date().toISOString() }];
    },
  };
  const result = await runner.run(ctx);
  assert.equal(result.yieldReason, 'max_steps');
  assert.equal(requests, 2);
  assert.ok(requestMessages[1]?.some(content => content.includes('[From: peer]\nnew update')),
    'message arriving after request #1 is included in request #2');
});

test('step context does not instruct natural-text acknowledgements or implicit yielding', () => {
  const text = buildStepContext({ capabilities: [capability('send')] });
  assert.equal(text, undefined);
});
