import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import type { ChatMessage, ModelAdapter, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { ConcurrencyModelAdapter, OpenAIAdapter } from '../../src/adapters/llm/index.js';

test('mail received during a real tool call enters the same wake once, in FIFO order after its result', async () => {
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const capabilities = [...createOrgCapabilities(), {
    name: 'rename', description: 'Run a gated operation', parameters: { type: 'object' },
    async execute() { start(); await gate; return { result: 'rename-ok' }; },
  }];
  const events: RuntimeEvent[] = [];
  const requests: ChatMessage[][] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 3 },
    telemetry: { emit: e => { events.push(e); } },
    runner: new LlmRunner({ async complete({ messages }) {
      requests.push([...messages]);
      const toolCalls = requests.length === 1
        ? [{ id: 'op', name: 'rename', arguments: '{}' }]
        : [{ id: 'reply', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'done' }) },
           { id: 'end', name: 'sleep', arguments: '{}' }];
      return { usage, message: { role: 'assistant', content: null, toolCalls } };
    } }, { maxSteps: 3 }),
  });
  const root = await runtime.start({ name: 'worker', instructions: 'work', model: 'm', initialMessage: 'begin',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const peer = await runtime.spawn(root.id, { name: 'peer', instructions: 'assist', model: 'm', start: 'standby', capabilities: [{ name: 'send', delegable: false }] });
  const completion = runtime.run();
  await started;
  try {
    runtime.send(peer.id, root.id, 'peer-mail');
    runtime.sendFromUser('user-mail', root.id);
    assert.equal(runtime.get(root.id).status, 'running');
    assert.equal(requests.length, 1);
  } finally { release(); }
  assert.equal((await completion).status, 'completed');
  assert.equal(requests.length, 2);
  assert.equal(events.filter(e => e.type === 'minion.wake').length, 1);
  const ordered = requests[1]!.flatMap(m => m.content?.match(/rename-ok|peer-mail|user-mail/g) ?? []);
  assert.deepEqual(ordered, ['rename-ok', 'peer-mail', 'user-mail']);
});

function fixture() {
  let sleeping = false;
  const invoked: string[] = [];
  const context: RunnerContext = {
    minion: { id: 'worker', name: 'worker', instructions: 'Do the task', model: 'test', capabilities: [], status: 'running', history: [] },
    messages: [], history: [], workspace: process.cwd(), signal: new AbortController().signal,
    capabilities: [{ name: 'sleep', description: 'End this wake normally', parameters: { type: 'object' } }],
    invoke: async name => { invoked.push(name); sleeping = name === 'sleep'; return { content: 'ok' }; },
    sleepRequested: () => sleeping,
    emit: () => {},
  };
  return { context, invoked };
}

const sleepCall = { id: 'end', name: 'sleep', arguments: '{}' };
const usage = { inputTokens: 9, outputTokens: 1, totalTokens: 10 };

test('sleep and wait at maxTokens, and a successful stepBack, stop the batch before trailing send', async () => {
  for (const [name, args, reason] of [
    ['sleep', {}, undefined],
    ['wait', { members: ['peer'] }, 'waiting_on_peers'],
    ['hire', { members: [{ name: 'peer', model: 'm', instructions: 'work', capabilities: ['sleep'] }], stepBack: true }, 'stepped_back'],
  ] as const) {
    const capabilities = createOrgCapabilities();
    const events: RuntimeEvent[] = [];
    const runtime = new Runtime({
      workspace: '.', capabilities, limits: { maxTokens: name === 'hire' ? 100 : 10, maxTurns: name === 'hire' ? 1 : 3, maxConcurrent: 1 }, concurrencyScope: 'wake',
      telemetry: { emit: event => { events.push(event); } },
      runner: new LlmRunner({ complete: async () => ({ usage, message: { role: 'assistant', content: null, toolCalls: [
        { id: 'control', name, arguments: JSON.stringify(args) },
        { id: 'tail', name: 'send', arguments: '{"to":"user","content":"must not run"}' },
      ] } }) }, { maxSteps: 1 }),
    });
    const root = await runtime.start({ name: 'lead', instructions: 'work', model: 'm',
      capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
    if (name === 'wait') await runtime.spawn(root.id, { name: 'peer', instructions: 'assist', model: 'm', capabilities: [{ name: 'sleep', delegable: false }] });
    await runtime.run();
    assert.equal(events.some(e => e.type === 'user.message'), false, name);
    assert.equal(events.filter(e => e.type === 'tool.skipped' && e.data?.toolCallId === 'tail').length, 1, name);
    assert.equal(events.filter(e => e.type === 'minion.sleep').length, name === 'sleep' ? 1 : 0, name);
    assert.equal(events.find(e => e.type === 'runner.yield')?.data?.reason, reason, name);
  }
});

test('the first dispatch after model.queued sees both direct user mail and the new return contact', async () => {
  let release!: () => void, queued!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const pending = new Promise<void>(resolve => { queued = resolve; });
  const requests: ChatMessage[][] = [];
  const adapter = new ConcurrencyModelAdapter({ async complete(request) {
    if (request.model === 'block') {
      await gate;
      return { usage, message: { role: 'assistant', content: 'ok' } };
    }
    requests.push(request.messages);
    return { usage, message: { role: 'assistant', content: null, toolCalls: [
      { id: 'reply', name: 'send', arguments: '{"to":"user","content":"done"}' }, sleepCall,
    ] } };
  } }, { maxConcurrent: 1 });
  const blocker = adapter.complete({ model: 'block', messages: [], capabilities: [] });
  const capabilities = createOrgCapabilities();
  const workerRunner = new LlmRunner(adapter, { maxSteps: 1 });
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 3 },
    telemetry: { emit: event => { if (event.type === 'model.queued') queued(); } },
    runner: { async run(ctx) {
      if (ctx.minion.parentId) return workerRunner.run(ctx);
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start({ name: 'lead', instructions: 'lead', model: 'm', initialMessage: 'begin',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const member = await runtime.spawn(root.id, { name: 'worker', instructions: 'work', model: 'm',
    capabilities: [{ name: 'send', delegable: false }] });
  const completion = runtime.run();
  await pending;
  try {
    assert.ok(!runtime.get(member.id).contacts?.includes('user'));
    runtime.sendFromUser('late-mail', member.id);
  } finally { release(); }
  await blocker;
  assert.equal((await completion).status, 'completed');
  assert.deepEqual(runtime.getUserMessages().map(m => [m.from, m.content]), [[member.id, 'done']]);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!.at(-1)!.content!, /^Contacts: user$/m);
  assert.doesNotMatch(JSON.stringify(requests[0]!.slice(0, -1)), /Contacts: user/);
  assert.doesNotMatch(JSON.stringify(runtime.get(member.id).history), /Contacts: user/);
  for (const history of [requests[0]!, runtime.get(member.id).history]) {
    assert.equal(history.filter(m => m.content?.includes('late-mail')).length, 1);
  }
});

test('image hydration and queue wait both drain new mail in order; the wire status stays fresh', async () => {
  const { context } = fixture();
  context.history = [{ role: 'user', content: 'image', contentParts: [{ type: 'image_ref', ref: {
    kind: 'workspace', id: 'img', mime: 'image/png', bytes: 1, uri: 'image.png', sha256: '0'.repeat(64),
  } }] }];
  const incoming: string[] = [];
  context.drainMessages = () => incoming.splice(0).map(id => ({ id, content: id, timestamp: 'now', from: 'user', to: 'worker' }));
  let team = 'old';
  context.teamSummary = () => team;
  context.capabilities.push({ name: 'send', description: 'Send', parameters: {} });
  let intermediate: ChatMessage[] = [], dispatched: ChatMessage[] = [];
  const result = await new LlmRunner({ async complete(request) {
    intermediate = request.messages.slice();
    incoming.push('queued');
    team = 'new';
    context.minion = { ...context.minion, contacts: [] };
    request.beforeDispatch?.();
    dispatched = request.messages;
    return { usage, message: { role: 'assistant', content: null, toolCalls: [sleepCall] } };
  } }, { maxSteps: 1, attachments: {
    inspect: async () => undefined,
    toDataUrl: async () => {
      incoming.push('hydrated');
      context.minion = { ...context.minion, contacts: ['user'] };
      return 'data:image/png;base64,AA==';
    },
  } }).run(context);
  assert.match(intermediate.at(-1)?.content ?? '', /hydrated[\s\S]*Contacts: user/);
  assert.deepEqual(dispatched.flatMap(m => m.source?.id ?? []), ['hydrated', 'queued']);
  assert.match(dispatched.at(-1)?.content ?? '', /Live teammates: new/);
  assert.doesNotMatch(JSON.stringify(dispatched), /Live teammates: old|Contacts: user/);
  assert.doesNotMatch(JSON.stringify(result.history), /Runtime status|data:image/);
});

test('a queued request advertises user only if send is both offered and still active', async () => {
  const send = { name: 'send', description: 'Send', parameters: {} };
  for (const initiallyGranted of [false, true]) {
    const { context } = fixture();
    context.minion = { ...context.minion, contacts: ['user'] };
    const sleep = context.capabilities;
    if (initiallyGranted) context.capabilities = [...sleep, send];
    const result = await new LlmRunner({ async complete(request) {
      assert.equal(JSON.stringify(request.messages).includes('Contacts: user'), initiallyGranted);
      context.capabilities = initiallyGranted ? sleep : [...sleep, send];
      request.beforeDispatch?.();
      assert.doesNotMatch(JSON.stringify(request.messages), /Contacts: user/);
      return { usage, message: { role: 'assistant', content: null, toolCalls: [sleepCall] } };
    } }, { maxSteps: 1 }).run(context);
    assert.equal(result.error, undefined);
    assert.equal(result.sleepRequested, true);
  }
});

test('budget reached in queue cancels dispatch without a failed step or token charge', async () => {
  const { context } = fixture();
  let exhausted = false;
  context.yieldRequested = () => exhausted ? 'maxTokens' : undefined;
  const result = await new LlmRunner({ async complete(request) {
    exhausted = true;
    request.beforeDispatch?.();
    return { usage, message: { role: 'assistant', content: null, toolCalls: [sleepCall] } };
  } }, { maxSteps: 1 }).run(context);
  assert.equal(result.yieldReason, 'maxTokens');
  assert.equal(result.error, undefined);
  assert.equal(result.usage?.totalTokens, 0);
});

test('Anthropic thinking continues private prose without assistant prefill or persisting the runtime boundary', async () => {
  const { context } = fixture();
  context.messages.push({ id: 'm1', from: 'user', to: 'worker', content: 'begin', timestamp: 'now' });
  const bodies: { thinking: { type: string }; messages: { role: string; content: unknown }[] }[] = [];
  context.teamSummary = () => bodies.length ? 'updated' : 'initial';
  const adapter = new OpenAIAdapter({ test: {
    model: 'claude-sonnet-4-5', protocol: 'anthropic-messages', stream: false, thinkingLevel: 'low', maxTokens: 4096,
  } }, { fetch: async (_url, options) => {
    bodies.push(JSON.parse(String(options?.body)));
    const first = bodies.length === 1;
    return Response.json({ role: 'assistant', type: 'message', stop_reason: first ? 'end_turn' : 'tool_use',
      content: first ? [{ type: 'text', text: 'private' }] : [{ type: 'tool_use', id: 'end', name: 'sleep', input: {} }],
      usage: { input_tokens: 1, output_tokens: 1 } });
  } });
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(context);
  assert.equal(result.sleepRequested, true, result.error);
  assert.equal(bodies[1]?.thinking.type, 'enabled');
  assert.deepEqual(bodies[1]?.messages.map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(bodies[1]?.messages.at(-1)), /Live teammates: updated/);
  assert.match(JSON.stringify(bodies[1]?.messages.at(-1)), /Your last text was not sent\. Use sleep if done\./);
  assert.equal(result.history?.filter(m => m.role === 'user').length, 1);
  assert.doesNotMatch(JSON.stringify(result.history), /Runtime status/);
});

test('private text allows explicit sleep without synthesizing a tool result', async () => {
  const { context, invoked } = fixture();
  let calls = 0;
  const adapter: ModelAdapter = {
    complete: async request => {
      calls++;
      if (calls === 1) return { usage, message: { role: 'assistant', content: 'A private observation.' } };
      assert.ok(request.messages.some(message => message.role === 'assistant' && message.content === 'A private observation.'));
      assert.equal(request.messages.filter(message => message.role === 'tool').length, 0, 'prose must not synthesize a tool result');
      return { usage, message: { role: 'assistant', content: null, toolCalls: [{ id: 'sleep-1', name: 'sleep', arguments: '{}' }] } };
    },
  };
  const result = await new LlmRunner(adapter, { maxSteps: 3 }).run(context);
  assert.equal(calls, 2);
  assert.deepEqual(invoked, ['sleep']);
  assert.equal(result.sleepRequested, true);
});

test('a wire-only reminder survives incoming mail and rearms after an explicit rewrite', async () => {
  const { context, invoked } = fixture();
  context.capabilities.push({ name: 'send', description: 'Send mail', parameters: { type: 'object' } });
  const deliveries: unknown[] = [];
  const invoke = context.invoke;
  context.invoke = async (name, args) => {
    if (name === 'send') deliveries.push(args);
    return invoke(name, args);
  };
  const inbox: RunnerContext['messages'] = [];
  context.drainMessages = () => inbox.splice(0);
  const checkpoints: ChatMessage[][] = [];
  context.checkpoint = history => checkpoints.push(structuredClone(history));
  const rewritten = { to: 'peer', content: 'Revised answer' };
  const replies: ChatMessage[] = [
    { role: 'assistant', content: 'Original-0027' },
    { role: 'assistant', content: 'Sending the revision', toolCalls: [{ id: 's', name: 'send', arguments: JSON.stringify(rewritten) }] },
    { role: 'assistant', content: 'Separate observation' },
    { role: 'assistant', content: null, toolCalls: [sleepCall] },
  ];
  const requests: ChatMessage[][] = [];
  const result = await new LlmRunner({ async complete(request) {
    if (requests.length === 1) inbox.push({ id: 'extra', from: 'other', to: 'worker', content: 'New question', timestamp: 'now' });
    request.beforeDispatch?.();
    requests.push(request.messages);
    return { usage, message: replies[requests.length - 1]! };
  } }, { maxSteps: replies.length }).run(context);
  assert.equal(result.sleepRequested, true);
  assert.deepEqual(invoked, ['send', 'sleep']);
  assert.deepEqual(deliveries, [rewritten]);
  assert.deepEqual(requests.map(r => JSON.stringify(r).match(/Your last text was not sent\./g)?.length ?? 0), [0, 1, 0, 1]);
  assert.equal(JSON.stringify(requests[1]).match(/Original-0027/g)?.length, 1);
  assert.match(requests[1]!.at(-1)!.content!, /New question[\s\S]*Your last text was not sent\. Use send with to and content, or sleep if done\.$/);
  assert.equal(result.history?.filter(m => m.source?.id === 'extra').length, 1);
  assert.doesNotMatch(JSON.stringify([checkpoints, result.history]), /Your last text was not sent/);
});

test('a custom send without a draft field never receives the preceding private text', async () => {
  const { context, invoked } = fixture();
  context.capabilities.push({ name: 'send', description: 'Send mail', parameters: { type: 'object' } });
  const replies: ChatMessage[] = [
    { role: 'assistant', content: 'Private text' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'attempt', name: 'send', arguments: '{"to":"peer","useDraft":true}' }] },
    { role: 'assistant', content: null, toolCalls: [sleepCall] },
  ];
  const result = await new LlmRunner({ async complete() {
    return { usage, message: replies.shift()! };
  } }, { maxSteps: 3 }).run(context);
  assert.deepEqual(invoked, ['sleep']);
  assert.match(result.history!.find(m => m.toolCallId === 'attempt')!.content!, /does not support useDraft/);
});

test('empty and reasoning-only responses do not rearm the reminder or reset the stall counter', async () => {
  const { context, invoked } = fixture();
  const reminders: boolean[] = [];
  const result = await new LlmRunner({ complete: async ({ messages }) => {
    reminders.push(JSON.stringify(messages).includes('Your last text was not sent.'));
    if (reminders.length > 3) throw new Error('unbounded prose loop');
    return { usage, message: { role: 'assistant', content: reminders.length === 1 ? 'Private observation' : null, reasoningContent: 'thinking' } };
  } }).run(context);
  assert.deepEqual(reminders, [false, true, false]);
  assert.equal(result.yieldReason, 'stalled');
  assert.notEqual(result.sleepRequested, true);
  assert.deepEqual(invoked, []);
});

test('updating the stall limit recomputes the derived tool error limit but keeps explicit overrides', async () => {
  for (const explicit of [undefined, 2]) {
    const { context } = fixture();
    context.invoke = async () => { throw new Error('tool error'); };
    let calls = 0;
    const runner = new LlmRunner({ complete: async () => ({ usage, message: {
      role: 'assistant', content: null, toolCalls: [{ ...sleepCall, arguments: JSON.stringify({ attempt: ++calls }) }],
    } }) }, { maxSteps: 10, maxConsecutiveErrorSteps: explicit });
    runner.setMaxStalledSteps(5);
    assert.equal((await runner.run(context)).yieldReason, 'error_loop');
    assert.equal(calls, explicit ?? 6);
  }
});

test('a truncated response cannot create or extend a reminder', async () => {
  for (const first of ['Private observation', '   ']) {
    const { context, invoked } = fixture();
    const reminders: boolean[] = [];
    const result = await new LlmRunner({ async complete({ messages }) {
      reminders.push(JSON.stringify(messages).includes('Your last text was not sent.'));
      if (reminders.length === 1) return { usage, message: { role: 'assistant', content: first } };
      if (reminders.length === 2) throw Object.assign(new Error('truncated'), { kind: 'length' });
      return { usage, message: { role: 'assistant', content: null, toolCalls: [sleepCall] } };
    } }, { maxSteps: 3 }).run(context);
    assert.deepEqual(reminders, [false, Boolean(first.trim()), false]);
    assert.deepEqual(invoked, ['sleep']);
    assert.equal(result.sleepRequested, true);
  }
});

test('a second private response stalls even with the generic stall limit disabled', async () => {
  const { context, invoked } = fixture();
  const events: RuntimeEvent[] = [];
  context.emit = event => { events.push(event); };
  let calls = 0;
  const adapter: ModelAdapter = {
    complete: async () => { calls++; return { usage, message: { role: 'assistant', content: 'Still thinking privately.' } }; },
  };
  const result = await new LlmRunner(adapter, { maxSteps: 3, maxStalledSteps: 0 }).run(context);
  assert.equal(calls, 2);
  assert.deepEqual(invoked, []);
  assert.notEqual(result.sleepRequested, true);
  assert.equal(result.yieldReason, 'stalled');
  assert.equal(events.find(e => e.type === 'runner.yield')?.data?.detail, 'unresolved_text');
  assert.deepEqual(result.history?.map(m => m.role), ['assistant', 'assistant']);
});
