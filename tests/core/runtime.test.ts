import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { MinionSpec, Runner, RuntimeEvent } from '../../src/core/types/index.js';
const capabilities = createOrgCapabilities({ capture: async () => 's1', restore: async () => {}, diff: async () => '' });
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const spec = (name = 'root', extra: Partial<MinionSpec> = {}): MinionSpec => ({ name, instructions: 'No predefined role', model: 'custom', capabilities: grants, initialMessage: 'begin', ...extra });
const opts = (runner: Runner) => ({ workspace: process.cwd(), runner: { async run(ctx: import('../../src/core/types/index.js').RunnerContext) {
  const result = await runner.run(ctx);
  if (!ctx.signal.aborted && result.error === undefined && !ctx.sleepRequested?.() && !ctx.yieldRequested?.()
    && ctx.capabilities.some(capability => capability.name === 'sleep')) await ctx.invoke('sleep', {});
  return result;
} }, capabilities });

test('runtime dynamically creates recursive team with arbitrary names/models', async () => {
  let runtime: Runtime;
  let madeMiddle = false;
  runtime = new Runtime(opts({ run: async ctx => {
    if (!ctx.minion.parentId && !madeMiddle) {
      madeMiddle = true;
      await runtime.spawn(ctx.minion.id, spec('orchid', { model: 'middle', capabilities: grants.filter(g => ['hire', 'send', 'sleep'].includes(g.name)) }));
    } else if (ctx.minion.name === 'orchid') {
      await runtime.spawn(ctx.minion.id, spec('cobalt', { model: 'leaf', capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }] }));
      runtime.send(ctx.minion.id, runtime.rootId, 'See artifact: result.md');
    } else if (ctx.minion.id === runtime.rootId) await ctx.invoke('send', { to: 'user', content: 'delivered' });
    return { usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
  } }));
  await runtime.start(spec());
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(runtime.list().length, 3);
  assert.deepEqual(new Set(runtime.list().map(m => m.model)), new Set(['custom', 'middle', 'leaf']));
  assert.ok(result.usage.totalTokens >= 3);
});

test('hire/configure reject unheld and nondelegable capability amplification', async () => {
  const runtime = new Runtime(opts({ run: async () => ({}) }));
  const root = await runtime.start(spec());
  const child = await runtime.spawn(root.id, spec('limited', { capabilities: [{ name: 'hire', delegable: true }, { name: 'send', delegable: false }] }));
  await assert.rejects(runtime.spawn(child.id, spec('bad', { capabilities: [{ name: 'retire', delegable: false }] })));
  await assert.rejects(runtime.spawn(child.id, spec('bad2', { capabilities: [{ name: 'send', delegable: true }] })));
  const leaf = await runtime.spawn(child.id, spec('leaf', { capabilities: [] }));
  await assert.rejects(runtime.configure(child.id, leaf.id, { capabilities: [{ name: 'retire', delegable: false }] }));
  await assert.rejects(runtime.configure(child.id, leaf.id, { capabilities: [{ name: 'send', delegable: true }] }));
  const next = spec('next', { capabilities: [] });
  await assert.rejects(runtime.spawn(leaf.id, next), /Capability not held: hire/);
  await runtime.configure(root.id, leaf.id, { capabilities: [{ name: 'hire', delegable: false }] });
  assert.equal((await runtime.spawn(leaf.id, next)).parentId, leaf.id);
  await runtime.configure(root.id, leaf.id, { capabilities: [] });
  await assert.rejects(runtime.spawnTeam(leaf.id, [spec('blocked')]), /Capability not held: hire/);
});

test('hydrate settles wake N even after N+1 starts, but never infers completion from idle alone', () => {
  for (const slept of [true, false]) {
    const events: RuntimeEvent[] = [];
    const runtime = Runtime.hydrate({
      rootId: 'minion-0',
      minions: [
        { ...spec(), id: 'minion-0', status: 'waiting', contacts: ['minion-1'] },
        { ...spec('child'), id: 'minion-1', parentId: 'minion-0', status: slept ? 'running' : 'idle' },
      ],
      wakeState: { 'minion-1': { sequence: 3, lastSleepWakeId: slept ? 2 : 1 } },
      waitStates: { 'minion-0': { waitingFor: ['minion-1'], waitWakeIds: { 'minion-1': 2 } } },
    }, {
      ...opts({ run: async () => ({}) }),
      telemetry: { emit(event) { events.push(event); } },
    });
    assert.equal(runtime.get('root').status, slept ? 'queued' : 'waiting');
    assert.deepEqual(events.filter(e => e.type === 'wait.settled').map(e => e.data?.settledBy), slept ? [['minion-1']] : []);
  }
});
test('wait normalizes caller names without creating reply receipts, and checks cycles before arming', async () => {
  const settled: unknown[] = [];
  const runtime = new Runtime({ ...opts({ run: async ctx => {
    if (ctx.minion.name === 'child') { runtime.sleep(ctx.minion.id); return { text: 'done' }; }
    if (ctx.minion.name === 'reviewer') {
      assert.throws(() => runtime.wait('reviewer', ['child', 'root']), /Cyclic waitFor/);
      settled.push(runtime.wait('reviewer', ['child']).settled?.[0]);
      settled.push(runtime.wait(ctx.minion.id, ['child']).settled?.[0]);
      runtime.sleep(ctx.minion.id);
      return { text: 'verified' };
    }
    if (!settled.length) {
      settled.push(runtime.wait('root', ['child']).settled?.[0]);
      runtime.send('root', 'reviewer', 'review');
      runtime.wait('root', ['reviewer']);
    } else runtime.send('root', 'user', 'verified');
    return {};
  } }), limits: { maxTurns: 6 } });
  const root = await runtime.start(spec());
  const child = await runtime.spawn('root', spec('child'));
  const [reviewer] = await runtime.spawnTeam('root', [spec('reviewer', { start: 'standby', initialMessage: undefined })]);
  assert.equal(child.parentId, root.id);
  assert.equal(reviewer?.parentId, root.id);
  await runtime.configure('root', 'reviewer', { contacts: ['child'] });
  assert.throws(() => runtime.wait('root', [root.id]), /cannot wait on itself/);
  const armed = runtime.wait('root');
  assert.equal(armed.waiting, true);
  assert.deepEqual(armed.pending, [child.id]);
  assert.equal((await runtime.run()).output, 'verified');
  assert.deepEqual(settled, Array(3).fill({ id: child.id, name: 'child', status: 'idle' }));
});

test('unconnected peers cannot send; unrelated peers cannot reconfigure', async () => {
  const runtime = new Runtime(opts({ run: async () => ({}) }));
  const root = await runtime.start(spec());
  const a = await runtime.spawn(root.id, spec('a'));
  const b = await runtime.spawn(root.id, spec('b'));
  assert.throws(() => runtime.send(a.id, b.id, 'disconnected'));
  await assert.rejects(runtime.configure(a.id, b.id, { instructions: 'hijack' }));
  await runtime.configure(root.id, a.id, { contacts: [b.id] });
  assert.doesNotThrow(() => runtime.send(a.id, b.id, 'connected'));
});

test('mail during active turn queues without self reentry; other minions run concurrently', async () => {
  let runtime: Runtime;
  let active = 0, maxActive = 0;
  const ids = new Set<string>(), turns = new Map<string, number>();
  const seen: string[] = [];
  const released: boolean[] = [];
  runtime = new Runtime({ ...opts({ run: async ctx => {
    assert.ok(!ids.has(ctx.minion.id), 'same minion reentered');
    ids.add(ctx.minion.id); active++; maxActive = Math.max(maxActive, active);
    try {
      const n = (turns.get(ctx.minion.id) ?? 0) + 1; turns.set(ctx.minion.id, n);
      seen.push(...ctx.messages.map(m => m.content));
      if (ctx.minion.name === 'root' && n === 1) {
        // Both slots were selected together. Defer the other slot before its wake begins.
        await runtime.configure(ctx.minion.id, 'c', { waitFor: [ctx.minion.id] });
        await new Promise(resolve => setImmediate(resolve));
        released.push(seen.includes('held'));
        await runtime.configure(ctx.minion.id, 'c', { waitFor: [] });
        await new Promise(resolve => setImmediate(resolve));
        released.push(seen.includes('held'));
        await runtime.spawn(ctx.minion.id, spec('a'));
        await runtime.spawn(ctx.minion.id, spec('b'));
      } else if (ctx.minion.name === 'a' && n === 1) {
        runtime.send(runtime.rootId, ctx.minion.id, 'queued-during');
        await new Promise(resolve => setImmediate(resolve));
      } else if (ctx.minion.name === 'a' && n === 2) runtime.send(runtime.rootId, 'user', 'ok');
      else if (ctx.minion.name === 'b') await new Promise(resolve => setImmediate(resolve));
      return {};
    } finally { active--; ids.delete(ctx.minion.id); }
  } }), limits: { maxConcurrent: 2, maxTurns: 12 } });
  const root = await runtime.start(spec());
  await runtime.spawn(root.id, spec('c', { initialMessage: 'held' }));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.deepEqual(released, [false, true], 'cancelled waits should use a free slot before the current wake finishes');
  assert.equal(result.turns, 5, 'a deferred slot must not consume an extra turn');
  assert.equal(maxActive, 2);
  assert.ok(seen.includes('queued-during'));
});

test('normal sleep drains the scheduler without user mail or a recovery wake', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    ...opts({ run: async () => ({}) }),
    telemetry: { emit: event => events.push(event) },
  });
  await runtime.start(spec());
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, undefined);
  assert.equal(result.turns, 1);
  assert.deepEqual(runtime.getUserMessages(), []);
  assert.deepEqual(events.filter(e => e.type === 'runtime.complete').map(e => e.data), [{ messageCount: 0 }]);
  assert.ok(!events.some(e => e.type === 'runtime.deadlock' || e.type === 'user.message'));
});

test('a runner paused at its step limit still gets bounded recovery for unresolved work', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities,
    runner: { run: async () => ({ yieldReason: 'max_steps' }) },
    telemetry: { emit: event => events.push(event) },
    limits: { maxDeadlockWakeups: 1, maxTurns: 10 },
  });
  await runtime.start(spec());
  const result = await runtime.run();
  const diagnostics = events.filter(event => event.type === 'runtime.deadlock');
  assert.equal(result.status, 'stopped');
  assert.equal(result.turns, 2);
  assert.deepEqual(diagnostics.map(event => event.data?.reason), ['unresolved', 'stalled']);
  assert.equal(diagnostics[0]?.data?.wakeup, 1);
  assert.equal(diagnostics[1]?.data?.maxWakeups, 1);
  assert.match(result.reason ?? '', /^stalled .*deadlock wakeup/);
});

test('cyclic waitFor configuration emits a wait_cycle diagnostic before rejecting', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    ...opts({ run: async () => ({}) }),
    telemetry: { emit: event => events.push(event) },
  });
  const root = await runtime.start(spec());
  const a = await runtime.spawn(root.id, spec('a'));
  const b = await runtime.spawn(root.id, spec('b'));
  await runtime.configure('root', a.id, { waitFor: [b.id] });
  await assert.rejects(runtime.configure(root.id, b.id, { waitFor: [a.id] }), /Cyclic waitFor relationship/);
  const cycle = events.find(event => event.type === 'runtime.deadlock' && event.data?.reason === 'wait_cycle');
  assert.ok(cycle);
  assert.match(String(cycle.data?.detail), /Cyclic waitFor relationship/);
  assert.deepEqual(cycle.data?.members, [b.id, a.id]);
});

test('user clarification resumes with retained history', async () => {
  let runtime: Runtime, turns = 0;
  runtime = new Runtime(opts({ run: async ctx => {
    if (++turns === 1) {
      runtime.send(ctx.minion.id, 'user', 'Which format?');
      return { history: [{ role: 'assistant', content: 'Need format.' }] };
    }
    assert.ok(ctx.messages.some(m => m.content === 'markdown'));
    assert.ok(ctx.history.some(m => m.content === 'Need format.'));
    runtime.send(ctx.minion.id, 'user', 'markdown delivered'); return {};
  } }));
  await runtime.start(spec());
  const first = await runtime.run();
  assert.equal(first.status, 'completed'); assert.equal(first.output, 'Which format?');
  const last = await runtime.continueRun('markdown');
  assert.equal(last.status, 'completed'); assert.equal(last.output, 'markdown delivered'); assert.equal(turns, 2);
});

test('configurable minion/turn/token budgets stop uncontrolled work', async () => {
  const limited = new Runtime({ ...opts({ run: async () => ({}) }), limits: { maxMinions: 1 } });
  const root = await limited.start(spec());
  await assert.rejects(limited.spawn(root.id, spec('excess')));
  const turns = new Runtime({ ...opts({ run: async () => ({}) }), limits: { maxTurns: 1, maxDeadlockWakeups: 5 } });
  await turns.start(spec());
  const tr = await turns.run(); assert.equal(tr.status, 'stopped'); assert.equal(tr.turns, 1);
  const tokens = new Runtime({ ...opts({ run: async () => ({ usage: { inputTokens: 8, outputTokens: 2, totalTokens: 10 } }) }), limits: { maxTokens: 5 } });
  await tokens.start(spec());
  const result = await tokens.run(); assert.equal(result.status, 'stopped'); assert.equal(result.usage.totalTokens, 10); assert.match(result.reason ?? '', /token|budget/i);
});

test('tool invocation rejects ungranted tools; transparent state persisted', async () => {
  const states: unknown[] = []; let runtime: Runtime;
  runtime = new Runtime({ ...opts({ run: async ctx => {
    assert.ok(!ctx.capabilities.some(c => c.name === 'secret'));
    await assert.rejects(ctx.invoke('secret', {})); runtime.send(ctx.minion.id, 'user', 'ok'); return {};
  } }), capabilities: [...capabilities, { name: 'secret', description: 'private', parameters: {}, execute: async () => 'no' }], persistState: state => { states.push(state); } });
  await runtime.start(spec()); assert.equal((await runtime.run()).status, 'completed'); assert.ok(states.length > 0);
});

test('history reset during active wake rejects stale history and recovers only with lesson', async () => {
  let runtime: Runtime, count = 0;
  runtime = new Runtime(opts({ run: async ctx => {
    if (++count === 1) {
      runtime.resetHistory(ctx.minion.id, ctx.minion.id, 'Use a smaller edit');
      assert.equal(ctx.signal.aborted, true);
      return { history: [{ role: 'assistant', content: 'FAILED STALE BRANCH' }] };
    }
    assert.ok(!ctx.history.some(m => /FAILED STALE/.test(m.content ?? '')));
    assert.ok(ctx.messages.some(m => /Use a smaller edit/.test(m.content)));
    runtime.send(ctx.minion.id, 'user', 'recovered'); return {};
  } }));
  await runtime.start(spec()); assert.equal((await runtime.run()).status, 'completed'); assert.equal(count, 2);
  assert.ok(!runtime.get(runtime.rootId).history.some(m => /FAILED STALE/.test(m.content ?? '')));
});

test('configuration changes refresh wake context and partial model usage survives failed turn', async () => {
  let runtime: Runtime;
  runtime = new Runtime(opts({ run: async ctx => {
    await runtime.configure(ctx.minion.id, ctx.minion.id, { model: 'reconfigured', instructions: 'New instructions', capabilities: grants.filter(g => g.name !== 'send') });
    assert.equal(ctx.minion.model, 'reconfigured');
    assert.equal(ctx.minion.instructions, 'New instructions');
    assert.ok(!ctx.capabilities.some(c => c.name === 'send'));
    ctx.emit({ type: 'model.complete', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } });
    throw new Error('later model failed');
  } }));
  await runtime.start(spec());
  const result = await runtime.run(); assert.equal(result.status, 'stopped');
  assert.equal(result.usage.totalTokens, 10, 'successful model step still consumes budget after later failure');
});

test('model events and returned aggregate usage are not double counted', async () => {
  let runtime: Runtime;
  runtime = new Runtime(opts({ run: async ctx => {
    const usage = { inputTokens: 3, outputTokens: 2, totalTokens: 5 };
    ctx.emit({ type: 'model.complete', usage }); runtime.send(ctx.minion.id, 'user', 'done'); return { usage };
  } }));
  await runtime.start(spec()); assert.equal((await runtime.run()).usage.totalTokens, 5);
});

test('contact reconfiguration replaces links and lifetime minion budget survives retirement', async () => {
  const runtime = new Runtime({ ...opts({ run: async () => ({}) }), limits: { maxMinions: 3 } });
  const root = await runtime.start(spec());
  const a = await runtime.spawn(root.id, spec('a'));
  const b = await runtime.spawn(root.id, spec('b'));
  await runtime.configure(root.id, a.id, { contacts: [b.id] });
  runtime.send(a.id, b.id, 'before narrowing');
  await runtime.configure(root.id, a.id, { contacts: [root.id] });
  assert.deepEqual(runtime.get(a.id).contacts, [root.id]);
  assert.throws(() => runtime.send(a.id, b.id, 'after narrowing'), /connect/i);
  await runtime.configure(root.id, a.id, { waitFor: [b.id] });
  await runtime.configure(root.id, b.id, { contacts: [] });
  await runtime.configure(root.id, root.id, { contacts: [] });
  runtime.send(a.id, root.id, 'manager link survives narrowing from either side');
  runtime.send(b.id, a.id, 'active dependency link survives narrowing');
  assert.equal(runtime.get(a.id).status, 'waiting', 'b has reported but has not completed a wake');
  await runtime.configure(root.id, a.id, { waitFor: [] });
  await runtime.configure(root.id, b.id, { contacts: [] });
  assert.throws(() => runtime.send(b.id, a.id, 'dependency is no longer active'), /connect/i);
  await runtime.retire(root.id, b.id);
  await assert.rejects(runtime.configure(root.id, a.id, { waitFor: [b.id] }), /retired/);
  assert.equal(runtime.get(a.id).status, 'queued', 'retired peers cannot produce a future wake');
  await assert.rejects(runtime.spawn(root.id, spec('replacement')), /budget|minion/i);
});

test('changing only waitMode does not treat messages as completion and never replays the initial message', async () => {
  const events: import('../../src/core/types/index.js').RuntimeEvent[] = [];
  let runtime!: Runtime;
  runtime = new Runtime({ ...opts({ run: async ctx => {
    if (ctx.minion.name === 'a') runtime.sleep(ctx.minion.id);
    return {};
  } }), telemetry: { emit: e => events.push(e) } });
  const root = await runtime.start(spec());
  const a = await runtime.spawn(root.id, spec('a', { start: 'standby', initialMessage: undefined }));
  const b = await runtime.spawn(root.id, spec('b'));
  const c = await runtime.spawn(root.id, spec('c', { waitFor: [a.id, b.id], waitMode: 'any' }));
  await runtime.configure(root.id, c.id, { waitFor: [a.id, b.id], waitMode: 'all' });
  runtime.send(a.id, c.id, 'partial result');
  assert.equal(runtime.get(c.id).status, 'waiting');
  await runtime.configure(root.id, c.id, { waitMode: 'any' });
  assert.equal(runtime.get(c.id).status, 'waiting', 'a message is not a completed wake');
  const settled = events.filter(e => e.type === 'wait.settled');
  assert.deepEqual(settled, []);
  await runtime.configure(root.id, c.id, { waitMode: 'all' });
  const { undelivered } = await runtime.retire(root.id, c.id);
  const undeliveredContents = undelivered.map(message => message.content);
  assert.ok(undeliveredContents.includes('begin'));
  assert.ok(undeliveredContents.includes('partial result'));
  assert.equal(undeliveredContents.filter(content => content === 'begin').length, 1);
  assert.equal(undeliveredContents.filter(content => content === 'partial result').length, 1);

  const d = await runtime.spawn(root.id, spec('d', { waitFor: [root.id] }));
  await runtime.configure(root.id, d.id, { waitFor: [b.id], initialMessage: 'new assignment' });
  assert.equal(events.filter(e => e.type === 'wait.settled').length, 0, 'new prompt must not settle the replaced wait');
});

test('batch and live waits admit races with an exit but reject closing the last exit atomically', async () => {
  const order: string[] = [];
  const runtime = new Runtime({ ...opts({ run: async ctx => {
    order.push(ctx.minion.name);
    if (ctx.minion.name === 'b') {
      await ctx.invoke('send', { to: 'user', content: 'done' });
    }
    if (ctx.minion.name !== 'root') runtime.sleep(ctx.minion.id);
    return { text: ctx.minion.name };
  } }), limits: { maxConcurrent: 1, maxDeadlockWakeups: 0 } });
  const root = await runtime.start(spec());
  const a = spec('a', { waitFor: ['b', 'exit'], waitMode: 'any' });
  const b = spec('b', { waitFor: ['a'], contacts: ['user'] });
  await assert.rejects(runtime.spawnTeam(root.id, [a, b, spec('exit', { waitFor: ['b'] })]), /Cyclic waitFor/);
  assert.equal(runtime.list().length, 1);
  await runtime.spawnTeam(root.id, [a, b, spec('exit')], { linkPeers: false });
  await assert.rejects(runtime.configure(root.id, 'a', { waitMode: 'all', name: 'changed' }, {
    gate: { requiredFiles: ['should-not-stick'] },
  }), /Cyclic waitFor/);
  assert.equal(runtime.getGate(), undefined);
  assert.equal((await runtime.run()).output, 'done');
  assert.deepEqual(order, ['root', 'exit', 'a', 'b']);
});

test('request-time model alias remains attributed after mid-request configuration', async () => {
  const events: import('../../src/core/types/index.js').RuntimeEvent[] = [];
  let runtime: Runtime;
  runtime = new Runtime({ ...opts({ run: async ctx => {
    const requestedModel = ctx.minion.model;
    await runtime.configure(ctx.minion.id, ctx.minion.id, { model: 'next-model' });
    ctx.emit({ type: 'model.complete', model: requestedModel, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } });
    runtime.send(ctx.minion.id, 'user', 'done'); return {};
  } }), telemetry: { emit: event => events.push(event) } });
  await runtime.start(spec()); await runtime.run();
  assert.equal(events.find(e => e.type === 'model.complete')?.model, 'custom');
});

test('runtime rejects cyclic waitFor, keeps acceptanceGate atomic on failed spawnTeam, sorts tool definitions, coalesces persistState, and clears cacheWriteInputTokens on continueRun', async () => {
  const persisted: Array<Record<string, unknown>> = [];
  let seenToolOrderA: string[] = [];
  let seenToolOrderB: string[] = [];
  let burstFlushes = 0;
  let phase = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities,
    limits: { maxConcurrent: 1 },
    persistState: state => { persisted.push(state); },
    runner: {
      async run(ctx) {
        if (ctx.minion.id === runtime.rootId && phase === 0) {
          phase = 1;
          // 1. Cyclic waitFor inside spawnTeam must reject without spawning anyone
          await assert.rejects(
            () => ctx.invoke('hire', {
              members: [
                { name: 'a', model: 'custom', instructions: 'a', capabilities: ['send'], waitFor: ['b'] },
                { name: 'b', model: 'custom', instructions: 'b', capabilities: ['send'], waitFor: ['a'] },
              ],
            }),
            /Cyclic waitFor/,
          );
          assert.equal(runtime.list().length, 1);

          // 2. Same capabilities passed in opposite order must produce identical deterministic tool order
          await ctx.invoke('hire', {
            members: [
              { name: 'worker-a', model: 'custom', instructions: 'a', capabilities: ['wait', 'send', 'sleep', 'members'] },
              { name: 'worker-b', model: 'custom', instructions: 'b', capabilities: ['members', 'sleep', 'send', 'wait'] },
            ],
          });
          // 3. Configure cyclic waitFor against an existing waiter must also reject cleanly
          const [wa, wb] = runtime.list().filter(m => m.id !== runtime.rootId);
          await runtime.configure(ctx.minion.id, wa!.id, { waitFor: [wb!.id] });
          await assert.rejects(
            () => runtime.configure(ctx.minion.id, wb!.id, { waitFor: [wa!.id] }),
            /Cyclic waitFor/,
          );
          assert.throws(() => runtime.wait(wb!.id, [wa!.id]), /Cyclic waitFor/);
          assert.throws(() => runtime.wait(wb!.id, [wa!.id, ctx.minion.id], 'all'), /Cyclic waitFor/);
          // The root can still settle independently, so this race is not a deadlock.
          assert.equal(runtime.wait(wb!.id, [wa!.id, ctx.minion.id], 'any').waiting, true);
          assert.throws(() => runtime.wait(ctx.minion.id, [wa!.id, wb!.id], 'any'), /Cyclic waitFor/);
          await runtime.configure(ctx.minion.id, wb!.id, { waitFor: [] });
          await runtime.configure(ctx.minion.id, wa!.id, { waitFor: [] });

          // 4. Emit cacheWriteInputTokens on turn 1 so we verify continueRun resets it
          ctx.emit({ type: 'model.complete', usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheWriteInputTokens: 60 } });

          // 5. Synchronous burst of state mutations coalesces into a single persistState flush
          await new Promise(resolve => setImmediate(resolve));
          const beforeBurst = persisted.length;
          runtime.setGate(runtime.rootId, null);
          runtime.send(runtime.rootId, wa!.id, 'go a');
          runtime.send(runtime.rootId, wb!.id, 'go b');
          await new Promise(resolve => setImmediate(resolve));
          burstFlushes = persisted.length - beforeBurst;
          await ctx.invoke('sleep', {});
          return { text: 'spawned' };
        }
        if (ctx.minion.name === 'worker-a') {
          seenToolOrderA = ctx.capabilities.map(c => c.name);
          await ctx.invoke('sleep', {});
          return { text: 'a done' };
        }
        if (ctx.minion.name === 'worker-b') {
          seenToolOrderB = ctx.capabilities.map(c => c.name);
          runtime.send(runtime.rootId, 'user', 'turn-1-done');
          await ctx.invoke('sleep', {});
          return { text: 'b done' };
        }
        if (ctx.minion.id === runtime.rootId && phase === 1) {
          phase = 2;
          runtime.send(runtime.rootId, 'user', 'turn-2-done');
          await ctx.invoke('sleep', {});
          return { text: 'turn 2 ok' };
        }
        return {};
      },
    },
  });
  await runtime.start(spec());
  const r1 = await runtime.run();
  assert.equal(r1.status, 'completed');
  assert.equal(r1.usage.cacheWriteInputTokens, 60);
  assert.deepEqual(seenToolOrderA, ['members', 'send', 'sleep', 'wait']);
  assert.deepEqual(seenToolOrderB, seenToolOrderA, 'tool definitions must be canonically sorted regardless of grant order');
  assert.ok(burstFlushes <= 2, `3 synchronous state mutations should coalesce into <=2 flushes, got ${burstFlushes}`);

  // continueRun from completed must clear cacheWriteInputTokens alongside cachedInputTokens
  const r2 = await runtime.continueRun('follow-up');
  assert.equal(r2.status, 'completed');
  assert.equal(r2.usage.cacheWriteInputTokens, undefined, 'continueRun must reset cacheWriteInputTokens');
});

test('default Runtime limits are unbounded (0) while hierarchical AcceptanceGate composes root and sub-manager gates without overwrite', async () => {
  let step = 0;
  let runtime!: Runtime;
  runtime = new Runtime(opts({
    async run(ctx) {
      if (ctx.minion.id === runtime.rootId && step === 0) {
        step = 1;
        ctx.emit({ type: 'model.complete', usage: { inputTokens: 400_000, outputTokens: 50_000, totalTokens: 450_000 } });
        runtime.setGate(ctx.minion.id, {
          requiredFiles: ['root-spec.md'],
          protectedPaths: ['locked.json'],
          protectedDigests: { 'locked.json': 'sha-root-1' },
          command: 'npm run check:root',
        });
        const sub = await runtime.spawn(ctx.minion.id, spec('sub-lead', {
          contacts: ['user'],
          capabilities: [
            { name: 'hire', delegable: true },
            { name: 'send', delegable: true },
            { name: 'sleep', delegable: false },
          ],
        }));
        // Spawn 35 standby leaves to prove default maxMinions=0 does not cut off at 32
        for (let i = 0; i < 35; i++) {
          await runtime.spawn(ctx.minion.id, spec(`leaf-${i}`, { start: 'standby', initialMessage: undefined, capabilities: [] }));
        }
        assert.ok(runtime.list().length >= 37);
        assert.equal(sub.name, 'sub-lead');
        return {};
      }
      if (ctx.minion.name === 'sub-lead') {
        await runtime.spawn(ctx.minion.id, spec('sub-worker', {
          start: 'standby',
          initialMessage: undefined,
          capabilities: [],
        }));
        assert.deepEqual(runtime.getGate()?.requiredFiles, ['root-spec.md']);
        runtime.send(ctx.minion.id, 'user', 'composed-ok');
        return {};
      }
      return {};
    },
  }));
  assert.deepEqual(runtime.getLimits(), {
    maxMinions: 0,
    maxConcurrent: 5,
    maxTurns: 0,
    maxTokens: 0,
    warnTokens: 0,
    maxDeadlockWakeups: 1,
  });
  await runtime.start(spec());
  const res = await runtime.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'composed-ok');
  assert.equal(res.usage.totalTokens, 450_000, 'default maxTokens=0 must not stop large runs');
});

test('org tools tolerate strict-schema placeholders on configure, hire, wait, and cap.activate while preserving real guards', async t => {
  const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createDiscoveryCapability } = await import('../../src/capabilities/org/index.js');
  const { createWorkspaceCapabilities } = await import('../../src/capabilities/workspace/index.js');
  const dir = await mkdtemp(join(tmpdir(), 'claw-strict-org-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'docs'), { recursive: true });
  await writeFile(join(dir, 'docs', 'gdd.md'), 'immutable\n', 'utf8');

  const customCaps = [
    ...capabilities,
    createWorkspaceCapabilities().find(c => c.name === 'read')!,
    createDiscoveryCapability(),
    { name: 'demo.tool', description: 'deferred', bundle: 'demo', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
  ];

  let workerWakeStarted!: () => void;
  const workerRunning = new Promise<void>(resolve => { workerWakeStarted = resolve; });
  let releaseWorker!: () => void;
  const workerGate = new Promise<void>(resolve => { releaseWorker = resolve; });

  let rootWake = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: dir,
    capabilities: customCaps,
    runner: {
      async run(ctx) {
        if (ctx.minion.id === runtime.rootId) {
          rootWake++;
          if (rootWake === 2) {
            runtime.send(ctx.minion.id, 'user', 'strict-org-ok');
            runtime.sleep(ctx.minion.id);
            return {};
          }
          // 1. activate_tools with names:[] alongside bundle
          const act = await ctx.invoke('activate_tools', { bundle: 'demo', names: [] }) as { activated: Array<{ name: string }> };
          assert.deepEqual(act.activated.map(a => a.name), ['demo.tool']);

          // 2. hire with directory in seedFiles reports clear directory error (not raw EISDIR)
          await assert.rejects(
            () => ctx.invoke('hire', {
              seedFiles: ['docs'],
              members: [{ name: 'bad', model: 'm', instructions: 'x', capabilities: ['send'] }],
            }),
            /Cannot read directory "docs"/,
          );

          // 3. hire with blank optional member fields
          await ctx.invoke('hire', {
            brief: '',
            sharedCapabilities: [],
            seedFiles: [],
            linkPeers: true,
            stepBack: false,
            members: [
              { name: 'w1', model: 'm', instructions: 'work', capabilities: ['send'], manager: '', start: '', waitMode: '', initialMessage: '', contacts: [], waitFor: [], writablePaths: ['docs/'] },
            ],
          });

          try {
            // 4. Wait until w1 is actively running, then configure with strict-filled placeholders
            await workerRunning;
            const updated = await ctx.invoke('configure', {
              member: 'w1',
              patch: {
                name: '',
                model: '',
                instructions: '',
                initialMessage: '',
                brief: 'Updated brief',
                capabilities: ['send', 'sleep', 'members'],
                writablePaths: ['docs/', 'src/'],
                waitFor: [],
                waitMode: 'all',
              },
            }) as { name: string; model: string; writablePaths?: string[]; capabilities: string[] };
            assert.equal(updated.name, 'w1');
            assert.equal(updated.model, 'm');
            assert.deepEqual(updated.writablePaths, ['docs/', 'src/']);
            assert.ok(updated.capabilities.includes('members'));

            // 5. Real waitFor on a running minion must still reject
            await assert.rejects(
              () => ctx.invoke('configure', { member: 'w1', patch: { waitFor: [runtime.rootId] } }),
              /Cannot set waitFor on running minion/,
            );

            // 6. Empty targets and mode default to waiting on active direct child w1.
            const waited = await ctx.invoke('wait', { members: [], mode: '' }) as { waiting: boolean; pending: string[] };
            assert.equal(waited.waiting, true, 'empty members:[] should fall back to direct children');
            assert.equal(waited.pending.length, 1);
            assert.throws(() => runtime.sleep(ctx.minion.id), /already yielded \(waiting_on_peers\)/);
          } finally {
            releaseWorker();
          }
          return {};
        }
        if (ctx.minion.name === 'w1') {
          workerWakeStarted();
          await workerGate;
          runtime.sleep(ctx.minion.id);
          return { text: 'w1 finished' };
        }
        return {};
      },
    },
  });
  const rootCaps = [
    ...grants,
    { name: 'read', delegable: false },
    { name: 'activate_tools', delegable: true },
    { name: 'demo.tool', delegable: true, deferred: true },
  ];
  await runtime.start(spec('root', { capabilities: rootCaps }));
  const res = await runtime.run();
  assert.equal(runtime.get(runtime.rootId).lastError, undefined);
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'strict-org-ok');
});

test('org.configure additive patches expand tools/scope/contacts safely and peer manager handoff completes while root sleeps', async () => {
  const customCaps = [
    ...capabilities,
    { name: 'ext.alpha', description: 'alpha', bundle: 'ext', parameters: { type: 'object', properties: {} }, execute: async () => ({ ok: true }) },
  ];
  let rootWakes = 0;
  let workerWakes = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities: customCaps,
    runner: {
      async run(ctx) {
        if (ctx.minion.id === runtime.rootId) {
          rootWakes++;
          // Root designs a self-managing peer team with manager handoff + waitFor + org.complete + stepBack:true
          await ctx.invoke('org.hire', {
            stepBack: true,
            members: [
              {
                name: 'peer-a',
                model: 'custom',
                instructions: 'First stream',
                manager: 'peer-coord',
                writablePaths: ['src/a/'],
                capabilities: ['org.send', 'org.sleep'],
              },
              {
                name: 'peer-b',
                model: 'custom',
                instructions: 'Second stream',
                manager: 'peer-coord',
                capabilities: ['org.send', 'org.sleep'],
              },
              {
                name: 'peer-coord',
                model: 'custom',
                instructions: 'Manage peers, expand scope if needed, and deliver',
                waitFor: ['peer-a', 'peer-b'],
                contacts: ['user'],
                capabilities: [
                  { name: 'configure', delegable: false },
                  { name: 'send', delegable: true },
                  { name: 'sleep', delegable: true },
                  { name: 'members', delegable: true },
                  { name: 'wait', delegable: false },
                  { name: 'ext.alpha', delegable: true, deferred: true },
                ],
              },
            ],
          });
          return {};
        }
        if (ctx.minion.name === 'peer-a') {
          workerWakes++;
          runtime.sleep(ctx.minion.id);
          return { text: `peer-a done (wake ${workerWakes})` };
        }
        if (ctx.minion.name === 'peer-b') {
          runtime.sleep(ctx.minion.id);
          return { text: 'peer-b done' };
        }
        if (ctx.minion.name === 'peer-coord') {
          // Verify peer-a's manager is peer-coord (not root), so peer-coord can configure it directly
          const before = runtime.get('peer-a');
          assert.equal(before.parentId, ctx.minion.id);
          assert.ok(!before.contacts?.includes(runtime.rootId!), 'peer managed by peer-coord should not auto-connect to root');

          // Additive configure expands capabilities (upgrading delegable + bundle), writablePaths, and contacts without losing existing grants
          const expanded = await ctx.invoke('configure', {
            member: 'peer-a',
            patch: {
              addCapabilities: ['members', { name: 'send', delegable: true }, 'bundle:ext'],
              addWritablePaths: ['src/shared/'],
              addContacts: ['peer-b'],
            },
          }) as { capabilities: string[]; delegable?: string[]; writablePaths?: string[]; contacts: string[] };
          assert.ok(expanded.capabilities.includes('send'));
          assert.ok(expanded.capabilities.includes('members'));
          assert.ok(expanded.capabilities.includes('ext.alpha'));
          assert.ok(expanded.delegable?.includes('send'), 'addCapabilities must upgrade delegable flag');
          assert.deepEqual(expanded.writablePaths, ['src/a/', 'src/shared/']);
          assert.ok(expanded.contacts.includes('peer-b'));

          // Unrestricted peer-b remains unrestricted when addWritablePaths is called
          const stillUnrestricted = await ctx.invoke('configure', {
            member: 'peer-b',
            patch: { addWritablePaths: ['src/b/'] },
          }) as { writablePaths?: string[] };
          assert.equal(stillUnrestricted.writablePaths, undefined);

          // Reject conflicting full + additive fields, but tolerate empty additive strict placeholders
          await assert.rejects(
            () => ctx.invoke('configure', { member: 'peer-a', patch: { capabilities: ['send'], addCapabilities: ['members'] } }),
            /not both/,
          );
          await ctx.invoke('configure', {
            member: 'peer-a',
            patch: { writablePaths: ['src/a/'], addWritablePaths: [], addCapabilities: [], addContacts: [] },
          });

          await ctx.invoke('send', { to: 'user', content: 'peer-crew-delivered' });
          runtime.sleep(ctx.minion.id);
          return {};
        }
        return {};
      },
    },
  });
  const rootCaps = [...grants, { name: 'ext.alpha', delegable: true, deferred: true }];
  await runtime.start(spec('root', { capabilities: rootCaps }));
  const res = await runtime.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'peer-crew-delivered');
  assert.equal(rootWakes, 1, 'root must stay asleep after handing off team management and delivery');
});

test('continueRun preserves custom warnTokens unless maxTokens changes and emits gate.updated cleared event when resetting completed gates', async () => {
  const events: RuntimeEvent[] = [];
  let turn = 0;
  let runtime!: Runtime;
  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities,
    limits: { maxTokens: 10_000, warnTokens: 5_000 },
    telemetry: { emit: e => events.push(e) },
    runner: {
      async run(ctx) {
        turn++;
        if (turn === 1) runtime.setGate(ctx.minion.id, { command: 'npm test', requiredFiles: ['out.txt'] });
        runtime.send(ctx.minion.id, 'user', `turn-${turn}-done`);
        await ctx.invoke('sleep', {});
        return { usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 } };
      },
    },
  });

  await runtime.start(spec('root'));
  const first = await runtime.run();
  assert.equal(first.status, 'completed');
  assert.equal(runtime.getLimits().warnTokens, 5_000);
  assert.equal(runtime.getGate()?.command, 'npm test');

  const eventsBeforeContinue = events.length;
  // 1. continueRun without maxTokens override preserves custom warnTokens (5000) and emits gate.updated { cleared: true }
  const second = await runtime.continueRun('follow-up 1');
  assert.equal(second.status, 'completed');
  assert.equal(runtime.getLimits().maxTokens, 10_000);
  assert.equal(runtime.getLimits().warnTokens, 5_000, 'continueRun without maxTokens override must not reset custom warnTokens');
  assert.equal(runtime.getGate(), undefined, 'completed run gate must be cleared on follow-up turn');

  const continueEvents = events.slice(eventsBeforeContinue);
  const clearGateEvents = continueEvents.filter(e => e.type === 'gate.updated');
  assert.equal(clearGateEvents.length, 1, 'clearing prior gate on continueRun must emit gate.updated');
  assert.deepEqual(clearGateEvents[0]!.data, { cleared: true });

  // 2. continueRun passing the exact same maxTokens (10_000) also preserves custom warnTokens (5000), and emits no duplicate gate.updated when no gate existed
  const eventsBeforeThird = events.length;
  const third = await runtime.continueRun('follow-up 2', { maxTokens: 10_000 });
  assert.equal(third.status, 'completed');
  assert.equal(runtime.getLimits().maxTokens, 10_000);
  assert.equal(runtime.getLimits().warnTokens, 5_000, 'passing unchanged maxTokens must preserve custom warnTokens instead of resetting to 8000 (80%)');
  assert.equal(events.slice(eventsBeforeThird).filter(e => e.type === 'gate.updated').length, 0, 'must not emit gate.updated when no gate was active');
});



