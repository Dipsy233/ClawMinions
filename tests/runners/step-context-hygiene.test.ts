import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { capacityStatusText } from '../../src/core/runtime/notices.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import { compactPrefix } from '../../src/runners/llm-loop/compact.js';
import type { ChatMessage, ModelAdapter, RunnerContext } from '../../src/core/types/index.js';

test('LlmRunner attaches [Runtime status] only on wire tail and keeps persisted/checkpointed history clean', async () => {
  const checkpoints: ChatMessage[][] = [];
  const wireRequests: ChatMessage[][] = [];
  let teamState = 'minion-1 "worker-a" (running, contact)';
  let step = 0;

  const adapter: ModelAdapter = {
    async complete(req) {
      wireRequests.push(req.messages.map(m => ({ ...m })));
      step++;
      if (step === 1) {
        teamState = 'minion-1 "worker-a" (idle, contact)';
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c1', name: 'read', arguments: JSON.stringify({ path: 'a.ts' }) }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (step === 2) {
        teamState = 'minion-1 "worker-a" (running, contact), minion-2 "worker-b" (running, contact)';
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c2', name: 'read', arguments: JSON.stringify({ path: 'b.ts' }) }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: { role: 'assistant', content: 'all done' },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };

  const ctx: RunnerContext = {
    minion: {
      id: 'minion-0',
      name: 'lead',
      model: 'm',
      instructions: 'coordinate',
      capabilities: [{ name: 'read', delegable: false }, { name: 'hire', delegable: true }],
      status: 'running',
      history: [],
    },
    messages: [{ id: 'message-0', from: 'user', to: 'minion-0', content: 'start task', timestamp: '2026-01-01T00:00:00Z' }],
    history: [],
    capabilities: [
      { name: 'read', description: 'Read file', parameters: { type: 'object' }, readOnly: true },
      { name: 'hire', description: 'Hire member', parameters: { type: 'object' } },
    ],
    workspace: process.cwd(),
    signal: new AbortController().signal,
    invoke: async () => ({ content: '1| ok' }),
    emit: () => {},
    teamSummary: () => teamState,
    checkpoint: h => checkpoints.push(h.map(m => ({ ...m }))),
  };

  const res = await new LlmRunner(adapter, { maxSteps: 3 }).run(ctx);
  assert.equal(res.text, 'all done');
  assert.equal(wireRequests.length, 3);

  // Each step wire tail carries its fresh ephemeral [Runtime status]
  assert.match(wireRequests[0]!.at(-1)!.content ?? '', /\[Runtime status\]\nLive teammates: minion-1 "worker-a" \(running/);
  assert.match(wireRequests[1]!.at(-1)!.content ?? '', /\[Runtime status\]\nLive teammates: minion-1 "worker-a" \(idle/);
  assert.match(wireRequests[2]!.at(-1)!.content ?? '', /\[Runtime status\]\nLive teammates:.*worker-b/);

  // Earlier wire messages in step 2 & step 3 must NOT carry stale [Runtime status] from earlier steps
  assert.doesNotMatch(wireRequests[1]![1]!.content ?? '', /\[Runtime status\]/);
  assert.doesNotMatch(wireRequests[2]![1]!.content ?? '', /\[Runtime status\]/);
  assert.doesNotMatch(wireRequests[2]![3]!.content ?? '', /\[Runtime status\]/);

  // Every checkpoint and final persisted history must be 100% free of [Runtime status]
  assert.ok(checkpoints.length >= 2);
  for (const snap of checkpoints) {
    for (const msg of snap) {
      assert.doesNotMatch(msg.content ?? '', /\[Runtime status\]/, 'checkpointed history must never contain [Runtime status]');
    }
  }
  for (const msg of res.history ?? []) {
    assert.doesNotMatch(msg.content ?? '', /\[Runtime status\]/, 'final history must never contain [Runtime status]');
  }
});

test('the live gate difference stays on every wire tail until the pinned gate is restored', async () => {
  const gate = { command: 'baseline' };
  let live: typeof gate | undefined = gate;
  const wires: ChatMessage[][] = [];
  const ctx: RunnerContext = {
    minion: { id: 'a', model: 'm', name: 'lead', instructions: '', status: 'running', history: [], contacts: ['user'], capabilities: [] },
    workspace: '.', signal: new AbortController().signal, history: [], messages: [],
    capabilities: ['read', 'send'].map(name => ({ name, description: name, parameters: { type: 'object' } })),
    get acceptanceGate() { return live; },
    emit() {}, invoke: async () => 'ok',
    checkpoint(history) { assert.doesNotMatch(JSON.stringify(history), /Acceptance gate|Runtime status/); },
  };
  const result = await new LlmRunner({ complete: async request => {
    // The same object may change during slot acquisition, including on a wake without mail.
    if (!wires.length) gate.command = 'changed';
    if (wires.length === 2) live = undefined;
    if (wires.length === 4) live = { command: 'baseline' };
    request.beforeDispatch?.();
    wires.push(request.messages);
    const id = String(wires.length);
    return { message: { role: 'assistant', content: null, toolCalls: [{ id, name: 'read', arguments: JSON.stringify({ path: id }) }] },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  } }, { maxSteps: 5 }).run(ctx);
  assert.equal(wires.length, 5);
  assert.match(wires[0]![0]!.content!, /command="baseline"/);
  for (const [index, messages] of wires.entries()) {
    assert.deepEqual(messages[0], wires[0]![0]);
    assert.doesNotMatch(JSON.stringify(messages.slice(1, -1)), /Acceptance gate|Runtime status/);
    const tail = messages.at(-1)!.content!;
    if (index < 2) assert.match(tail, /Acceptance gate: command="changed"/);
    else if (index < 4) assert.match(tail, /Acceptance gate cleared\./);
    else assert.doesNotMatch(tail, /Acceptance gate/);
  }
  assert.doesNotMatch(JSON.stringify(result.history), /Acceptance gate|Runtime status/);
});

test('capacityStatusText hides request concurrency internals, suppresses routine token bands, and thresholds hard quotas', () => {
  const base = {
    canHire: true,
    active: 3,
    maxConcurrent: 5,
    concurrencyScope: 'request' as const,
    maxMinions: 0,
    maxTurns: 0,
    maxTokens: 100_000,
    turns: 2,
    actorsCount: 3,
    tokenWarned: false,
    budgetTokens: 20_000,
  };

  // Unbounded minion/turn quotas in request scope -> completely silent (no active wakes, no FIFO queue, no 0-25% band)
  assert.equal(capacityStatusText(base), undefined);

  // Plenty of headroom (> max(3, ceil(limit * 0.25))) -> still silent
  assert.equal(
    capacityStatusText({ ...base, maxMinions: 20, actorsCount: 4, maxTurns: 40, turns: 5 }),
    undefined,
  );

  // Low remaining member creations (20 * 0.25 = 5, remaining = 5 <= 5) -> surfaced
  const lowMinions = capacityStatusText({ ...base, maxMinions: 20, actorsCount: 15, maxTurns: 40, turns: 5 });
  assert.equal(lowMinions, 'Team capacity: remaining member creations: 5.');
  assert.doesNotMatch(lowMinions!, /active wakes|FIFO|concurrency|weighted tokens/);

  // Low remaining wakes (small cap: max(3, ceil(8 * 0.25)) = 3, remaining = 3 <= 3) -> surfaced
  const lowBoth = capacityStatusText({ ...base, maxMinions: 10, actorsCount: 8, maxTurns: 8, turns: 5 });
  assert.equal(lowBoth, 'Team capacity: remaining member creations: 2; remaining wakes: 3.');

  // Wake scope keeps slot count for explicit wake-bounded callers, still omits routine token band
  const wakeMode = capacityStatusText({ ...base, concurrencyScope: 'wake', maxMinions: 20, actorsCount: 2, maxTurns: 40, turns: 1 });
  assert.equal(wakeMode, 'Team capacity: 3/5 concurrent slots in use (including you).');
});

test('buildTeamSummary drops transient queued counts and scopes worker visibility to connected neighbors', async () => {
  const capabilities = createOrgCapabilities();
  const capturedSummaries = new Map<string, string>();

  const runtime = new Runtime({
    workspace: process.cwd(),
    capabilities,
    concurrencyScope: 'request',
    runner: {
      async run(ctx) {
        capturedSummaries.set(ctx.minion.name, ctx.teamSummary?.() ?? '');
        if (ctx.minion.name === 'root') {
          await runtime.spawnTeam(ctx.minion.id, [
            { name: 'worker-a', model: 'm', instructions: 'a', capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }] },
            { name: 'worker-b', model: 'm', instructions: 'b', capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }] },
            { name: 'isolated-c', model: 'm', instructions: 'c', capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }] },
          ], { linkPeers: false });
          await ctx.invoke('configure', { member: 'worker-a', patch: { addContacts: ['worker-b'] } });
          // Queue an extra message to worker-b so pending(worker-b) > 0 while summaries are inspected
          runtime.send(ctx.minion.id, 'worker-b', 'extra note');
          capturedSummaries.set('root-after-spawn', ctx.teamSummary?.() ?? '');
          runtime.send(ctx.minion.id, 'user', 'done');
        }
        await ctx.invoke('sleep', {});
        return { text: 'ok' };
      },
    },
  });

  await runtime.start({
    name: 'root',
    model: 'm',
    instructions: 'coord',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })),
  });
  const res = await runtime.run();
  assert.equal(res.status, 'completed');

  const rootSummary = capturedSummaries.get('root-after-spawn') ?? '';
  assert.match(rootSummary, /\bworker-a \(/);
  assert.match(rootSummary, /\bworker-b \(/);
  assert.match(rootSummary, /\bisolated-c \(/);
  assert.doesNotMatch(rootSummary, /minion-\d+/, 'Live teammates must use clean handles without internal IDs');
  assert.doesNotMatch(rootSummary, /\d+ queued/, 'transient queued count must not appear in Live teammates');

  // worker-a is connected to root (manager) and worker-b, NOT isolated-c
  const workerASummary = capturedSummaries.get('worker-a') ?? '';
  assert.match(workerASummary, /\broot \(/);
  assert.match(workerASummary, /\bworker-b \(/);
  assert.doesNotMatch(workerASummary, /\bisolated-c\b/, 'non-coordinator workers must only see connected/awaiting neighbors');
  assert.doesNotMatch(workerASummary, /\d+ queued/);
});

test('compactPrefix instructs models to refresh via canonical short tool name "read"', () => {
  const state = { version: 1, end: 1, digest: 'abc', summary: 'Prior work summary.' } as const;
  const prefix = compactPrefix([{ role: 'user', content: 'goal', source: { id: 'm0', from: 'user' } }], state);
  const summaryMsg = prefix.at(-1)?.content ?? '';
  assert.match(summaryMsg, /Use force:true on read to refresh\./);
  assert.doesNotMatch(summaryMsg, /workspace\.read/);
  assert.doesNotMatch(compactPrefix([], state, false).at(-1)!.content!, /on read/);
});

test('large teams retain actionable contact handles after the detailed roster is elided', async () => {
  const capabilities = createOrgCapabilities();
  let roster = '', contacts = '';
  const runtime = new Runtime({ workspace: '.', capabilities, runner: { async run(ctx) {
    roster = ctx.teamSummary?.() ?? '';
    contacts = ctx.teamSummary?.(true) ?? '';
    await ctx.invoke('send', { to: 'user', content: 'done' });
    await ctx.invoke('sleep', {});
    return {};
  } } });
  const root = await runtime.start({ name: 'lead', instructions: 'coord', model: 'm', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const team = await runtime.spawnTeam(root.id, Array.from({ length: 14 }, (_, i) => ({
    name: i === 13 ? 'x'.repeat(45) : `worker-${i}`, instructions: 'task', model: 'm', start: 'standby' as const,
  })));
  assert.equal((await runtime.run()).status, 'completed');
  assert.ok(roster.includes(`other contacts: worker-12, ${team[13]!.id}`));
  assert.ok(contacts.endsWith(`worker-12, ${team[13]!.id}`));
  assert.doesNotMatch(contacts, /idle|status|scope|…/);
});

test('a fallback manager is not advertised as reachable after an intermediate member retires', async () => {
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  let system = '';
  const runtime = new Runtime({ workspace: '.', capabilities, runner: new LlmRunner({ async complete(req) {
    const prompt = req.messages[0]!.content!;
    if (prompt.includes('Current actor: leaf')) system = prompt;
    return { message: { role: 'assistant', content: null, toolCalls: [
      ...(prompt.includes('Current actor: lead') ? [{ id: 's', name: 'send', arguments: '{"to":"user","content":"done"}' }] : []),
      { id: 'end', name: 'sleep', arguments: '{}' },
    ] } };
  } }) });
  const root = await runtime.start({ name: 'lead', instructions: 'coordinate', model: 'm', capabilities: grants });
  const parent = await runtime.spawn(root.id, { name: 'middle', instructions: 'work', model: 'm', capabilities: grants });
  const leaf = await runtime.spawn(parent.id, { name: 'leaf', instructions: 'work', model: 'm', capabilities: grants });
  await runtime.retire(root.id, parent.id);
  assert.ok(!runtime.get(leaf.id).contacts?.includes(root.id));
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(system, /Manager: lead \(not connected\)/);
});
