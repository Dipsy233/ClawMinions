import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner, buildStepContext, buildSystemPrompt } from '../../src/runners/llm-loop/index.js';
import type { RunnerContext } from '../../src/core/types/index.js';

const capability = (name: string) => ({ name, description: name, parameters: { type: 'object' } });

test('members see only the shared communication and workspace facts before their identity', () => {
  const prompt = buildSystemPrompt({
    minion: {
      id: 'm1', parentId: 'm0', name: 'worker', instructions: 'Do work', model: 'test', status: 'running', history: [],
      capabilities: [{ name: 'send', delegable: false }, { name: 'wait', delegable: false }, { name: 'sleep', delegable: false }],
    },
    workspace: '/workspace',
    capabilities: [capability('send'), capability('wait'), capability('sleep')],
  });
  assert.equal(prompt, [
    'Only send delivers a message. Other text stays in your own history.',
    'sleep ends your current wake. New mail wakes you again.',
    'All members share the workspace. Use relative paths.',
    '', 'Workspace: /workspace', '', 'Current actor: worker | Manager: m0', '', 'Do work',
  ].join('\n'));
});

test('prompts distinguish built-in sleep from capabilities a manager needs to grant', () => {
  const prompt = (delegable?: boolean) => {
    const capabilities = [{ name: 'hire', delegable: true }, { name: 'send', delegable: true }];
    if (delegable !== undefined) capabilities.push({ name: 'sleep', delegable });
    return buildSystemPrompt({
      minion: { id: 'm1', name: 'worker', instructions: 'work', model: 'test', status: 'running', history: [], capabilities },
      workspace: '/workspace', capabilities: capabilities.map(grant => grant.name === 'sleep'
        ? { ...capability('sleep'), builtinSleep: true } : capability(grant.name)),
    });
  };
  assert.doesNotMatch(prompt(), /\bsleep\b|Use wait/);
  for (const delegable of [false, true]) {
    assert.match(prompt(delegable), /sleep ends your current wake/);
    assert.match(prompt(delegable), /Every member has sleep\. You can grant only capabilities you hold as delegable\./);
    assert.doesNotMatch(prompt(delegable), /Grant sleep|Delegable capabilities:.*sleep|reports to your manager/);
  }
});

test('prompt does not equate local messaging, skill or deferred tool access with delegation', () => {
  const prompt = (delegable: boolean, contacts = ['user']) => buildSystemPrompt({
    minion: {
      id: 'm1', name: 'worker', instructions: 'work', model: 'test', status: 'running', history: [], contacts,
      capabilities: ['hire', 'skill', 'send', 'remote'].map(name => ({ name, delegable, deferred: name === 'remote' })),
    },
    workspace: '.', capabilities: ['hire', 'skill', 'send'].map(capability),
    availableSkills: [{ name: 'local', description: 'local skill' }],
    deferredBundles: [{ bundle: 'remote', count: 1, tools: ['remote'] }],
    delegableBundles: delegable ? ['remote'] : [],
  });
  assert.equal(prompt(false), prompt(false, []), 'changing contacts must not invalidate the system prefix');
  assert.match(prompt(false), /Available skills: local \(local skill\)/);
  assert.match(prompt(false), /Deferred capability bundles: remote \(1 tools\)/);
  assert.doesNotMatch(prompt(false), /Delegable capabilities:|Delegable bundles:|activate_tools/);
  assert.doesNotMatch(prompt(true, []), /The user is the contact/);
  assert.match(prompt(true), /Delegable capabilities: hire, send, skill/);
  assert.match(prompt(true), /Delegable bundles: bundle:remote/);
  assert.doesNotMatch(prompt(true), /call skill|delegate skill|share "user"/);
});

test('default actions and user contact facts are independent of send delegation', () => {
  const grants = ['hire', 'sleep', 'send'].map(name => ({ name, delegable: false }));
  const prompt = (contacts: string[]) => buildSystemPrompt({
    minion: { id: 'm1', parentId: 'm0', name: 'manager', instructions: 'work', model: 'test',
      status: 'running', history: [], capabilities: grants, contacts },
    workspace: '.', capabilities: [capability('hire'), { ...capability('sleep'), builtinSleep: true }, { ...capability('send'), builtinSend: true }],
  });
  assert.ok(prompt(['user']).includes('Every member has send and sleep. You can grant only capabilities you hold as delegable.'));
  assert.doesNotMatch(prompt(['user']), /Delegable capabilities:.*send/);
  assert.equal(prompt(['user']), prompt([]));
  const live = { capabilities: [capability('send')], userIsContact: true };
  assert.equal(buildStepContext(live), 'Contacts: user');
  assert.equal(buildStepContext({ ...live, contacts: 'peer' }), 'Contacts: user, peer');
  assert.equal(buildStepContext({ ...live, userIsContact: false, contacts: 'peer' }), 'Contacts: peer');
  assert.equal(buildStepContext({ ...live, capabilities: [] }), undefined);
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
