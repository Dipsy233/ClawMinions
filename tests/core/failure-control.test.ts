import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { JsonObject, Message, Minion, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities();
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const spec = (name: string) => ({ name, model: 'm', instructions: 'test', capabilities: grants, initialMessage: 'start' });

for (const outcome of ['throw', 'error', 'stop', 'stopMinion']) {
  test(`root ${outcome} returns only uncheckpointed messages ahead of later mail across hydrate and retry`, async () => {
    let saved!: JsonObject;
    const events: RuntimeEvent[] = [];
    const replay: string[] = [];
    let runtime!: Runtime;
    const options = {
      workspace: '.', capabilities, limits: { maxDeadlockWakeups: 0 },
      persistState: (state: JsonObject) => { saved = structuredClone(state); },
      telemetry: { emit: (event: RuntimeEvent) => { events.push(event); } },
      runner: { async run(ctx: RunnerContext) {
        if (ctx.history.length) {
          replay.push(...ctx.messages.map(message => message.content));
          await ctx.invoke('send', { to: 'user', content: 'done' });
          await ctx.invoke('sleep', {});
          return {};
        }
        const first = ctx.messages[0]!;
        ctx.checkpoint?.([{ role: 'user', content: first.content, source: { id: first.id, from: first.from } }]);
        runtime.sendFromUser('drained');
        ctx.drainMessages?.();
        runtime.sendFromUser('later');
        if (outcome === 'stop') runtime.stop();
        if (outcome === 'stopMinion') runtime.stopMinion('root');
        if (outcome === 'error') return { error: 'failure', history: ctx.minion.history };
        throw new Error('interrupted');
      } },
    };
    runtime = new Runtime(options);
    const root = await runtime.start(spec('root'));
    const first = await runtime.run();
    // Pausing a single member drains the scheduler without stopping the whole run.
    assert.equal(first.status, outcome === 'stopMinion' ? 'completed' : 'stopped');
    if (outcome === 'stopMinion') {
      assert.deepEqual(saved.pausedMinions, [root.id]);
      assert.ok(events.some(e => e.type === 'minion.stopped' && e.minionId === root.id));
      assert.ok(!events.some(e => e.type === 'runtime.deadlock'));
    }
    assert.deepEqual(runtime.get(root.id).history.map(m => m.content), ['start']);
    assert.deepEqual((saved.mailboxes as Record<string, Message[]> | undefined)?.[root.id]?.map(m => m.content), ['drained', 'later']);
    assert.ok(!events.some(event => event.type === 'minion.sleep' || event.type === 'mailbox.dead_letter'));
    assert.equal((saved.minions as Minion[])[0]?.retryable, true);
    assert.equal(Boolean(saved.deliveryAttempts), outcome === 'throw' || outcome === 'error');
    runtime = Runtime.hydrate(saved, options);
    const { completion, minionId } = await runtime.beginRetryMinion(root.id);
    assert.equal(minionId, root.id);
    const retried = await completion;
    assert.equal(retried.status, 'completed');
    assert.deepEqual(replay, ['drained', 'later']);
  });
}

test('a pause cannot turn queued mail or retry into permission to skip a dependency', async () => {
  let saved!: JsonObject;
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1 },
    persistState: state => { saved = structuredClone(state); },
    runner: { async run() { return {}; } },
  });
  const root = await runtime.start(spec('root'));
  const target = await runtime.spawn(root.id, spec('worker'));
  const observer = await runtime.spawn(root.id, { ...spec('observer'), waitFor: ['worker'] });
  runtime.stopMinion(observer.id);
  runtime.sendFromUser('later', observer.id);
  assert.equal(runtime.get(observer.id).status, 'waiting');
  await assert.rejects(runtime.retryMinion(observer.id), /waiting/);
  runtime.stop();
  await runtime.run();
  const waits = saved.waitStates as Record<string, JsonObject>;
  assert.deepEqual(waits[observer.id]?.waitingFor, [target.id]);
  assert.equal((saved.minions as Minion[]).find(m => m.id === observer.id)?.retryable, false);
});

test('retry restores waitFor progress without replaying an earlier user send', async () => {
  let runs = 0;
  const messages: Message[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxConcurrent: 1, maxDeadlockWakeups: 0 },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'worker' && ++runs === 1) throw new Error('interrupted');
      if (ctx.minion.name === 'observer') messages.push(...ctx.messages);
      if (ctx.minion.name === 'root' && !ctx.history.length) await ctx.invoke('send', { to: 'user', content: 'accepted' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  await runtime.spawn(root.id, spec('worker'));
  await runtime.spawn(root.id, { ...spec('observer'), waitFor: ['worker'] });
  assert.equal((await runtime.run()).status, 'stopped');
  assert.equal(messages.length, 0);
  const result = await runtime.retryMinion('worker');
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'accepted');
  assert.equal(messages.filter(m => m.metadata?.waitCompletion).length, 1);
});

test('compact resumeAfter admits an interrupted wake only once, and never after consuming the remaining budget', async () => {
  for (const maxTokens of [0, 10]) {
    let count = 0;
    const runtime = new Runtime({
      workspace: '.', capabilities, limits: { maxDeadlockWakeups: 0, maxTokens },
      runner: {
        async run(ctx) {
          if (++count === 1) return { yieldReason: 'max_steps' };
          await ctx.invoke('send', { to: 'user', content: 'done' });
          await ctx.invoke('sleep', {});
          return {};
        },
        async compact() {
          return { applied: false, compact: null, usage: { inputTokens: 9, outputTokens: 1, totalTokens: 10 } };
        },
      },
    });
    await runtime.start(spec('root'));
    assert.equal((await runtime.run()).status, 'stopped');
    const compacted = await runtime.compactMinion('root', { resumeAfter: true });
    assert.equal(compacted.resumed, maxTokens === 0);
    await assert.rejects(runtime.beginRetryMinion('root'));
    assert.equal((await runtime.run()).status, maxTokens === 0 ? 'completed' : 'stopped');
    assert.equal(count, maxTokens === 0 ? 2 : 1);
  }
});

test('retry admission respects exhausted budgets, including the persisted UI flag', async () => {
  let saved!: JsonObject;
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 1 },
    persistState: state => { saved = state; },
    runner: { async run() { throw new Error('interrupted'); } },
  });
  await runtime.start(spec('root'));
  await runtime.run();
  assert.equal((saved.minions as Minion[])[0]?.retryable, false);
  await assert.rejects(runtime.beginRetryMinion('root'), /budget/);
  assert.equal(runtime.get('root').lastError, 'interrupted');
});

test('crossing warnTokens while sending and sleeping does not schedule a redundant user response', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTokens: 100, warnTokens: 60 },
    telemetry: { emit: event => { events.push(event); } },
    runner: { async run(ctx) {
      ctx.emit({ type: 'model.complete', usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } });
      await ctx.invoke('send', { to: 'user', content: 'answer' });
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(events.filter(event => event.type === 'budget.warning').length, 1);
  assert.equal(events.filter(event => event.type === 'user.message').length, 1);
  assert.equal(events.filter(event => event.type === 'minion.wake').length, 1);
});
