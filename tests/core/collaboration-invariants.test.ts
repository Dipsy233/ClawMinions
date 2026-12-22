import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { MinionSpec, Runner, RuntimeEvent } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities();
const grants = capabilities.map(({ name }) => ({ name, delegable: true }));
const spec = (name: string, extra: Partial<MinionSpec> = {}): MinionSpec => ({
  name,
  instructions: 'Test collaboration invariant',
  model: 'm',
  capabilities: grants,
  initialMessage: 'begin',
  ...extra,
});

const makeRuntime = (runner: Runner, limits?: ConstructorParameters<typeof Runtime>[0]['limits']) => new Runtime({
  workspace: process.cwd(),
  capabilities,
  runner,
  ...(limits ? { limits } : {}),
});

test('runtime rejects organization mutations after completion and stop', async () => {
  let runtime!: Runtime;
  runtime = makeRuntime({
    async run(ctx) {
      runtime.send(ctx.minion.id, 'user', 'done');
      return {};
    },
  });
  const root = await runtime.start(spec('root'));
  const completed = await runtime.run();
  assert.equal(completed.status, 'completed');
  assert.throws(() => runtime.send(root.id, 'user', 'late'), /Runtime is completed/);
  await assert.rejects(
    runtime.spawn(root.id, spec('late-worker')),
    /Runtime is completed/,
  );

  const stopped = makeRuntime({ run: async () => ({}) });
  const stoppedRoot = await stopped.start(spec('root'));
  stopped.stop('manual stop');
  assert.throws(() => stopped.send(stoppedRoot.id, 'user', 'late'), /Runtime is stopped/);
  await assert.rejects(
    stopped.spawn(stoppedRoot.id, spec('late-worker')),
    /Runtime is stopped/,
  );
});

test('waiters settle only after the sender finishes its wake', async () => {
  const events: RuntimeEvent[] = [];
  let runtime!: Runtime;
  let signalWorkerSent!: () => void;
  let releaseWorker!: () => void;
  const workerSent = new Promise<void>(resolve => { signalWorkerSent = resolve; });
  const workerGate = new Promise<void>(resolve => { releaseWorker = resolve; });
  let verifierWokeAfterWorker = false;

  runtime = new Runtime({
    workspace: process.cwd(),
    capabilities,
    telemetry: { emit: event => events.push(event) },
    runner: {
      async run(ctx) {
        if (ctx.minion.name === 'root') {
          await runtime.spawnTeam(ctx.minion.id, [
            spec('worker', { initialMessage: 'work' }),
            spec('verifier', {
              waitFor: ['worker'],
              contacts: ['user'],
              initialMessage: 'verify',
            }),
          ], { stepBack: true });
          return {};
        }
        if (ctx.minion.name === 'worker') {
          runtime.send(ctx.minion.id, 'verifier', 'progress report');
          signalWorkerSent();
          await workerGate;
          runtime.sleep(ctx.minion.id);
          return { text: 'worker final result' };
        }
        if (ctx.minion.name === 'verifier') {
          verifierWokeAfterWorker = true;
          assert.ok(ctx.messages.some(message => /Wait completed/.test(message.content) || /progress report/.test(message.content)));
          runtime.send(ctx.minion.id, 'user', 'verified');
          runtime.sleep(ctx.minion.id);
          return {};
        }
        return {};
      },
    },
  });

  await runtime.start(spec('root'));
  const run = runtime.run();
  await workerSent;
  assert.equal(runtime.get('verifier').status, 'waiting');
  assert.equal(events.some(event => event.type === 'wait.settled'), false);

  releaseWorker();
  const result = await run;
  assert.equal(result.status, 'completed');
  assert.equal(verifierWokeAfterWorker, true);
  assert.equal(result.output, 'verified');
});

test('natural completion does not hide a still-waiting member', async () => {
  let runtime!: Runtime;
  let signalWorkerStarted!: () => void;
  const workerStarted = new Promise<void>(resolve => { signalWorkerStarted = resolve; });
  runtime = makeRuntime({
    async run(ctx) {
      if (ctx.minion.name === 'root') {
        const worker = await runtime.spawn(ctx.minion.id, spec('paused-worker', { initialMessage: 'work' }));
        await workerStarted;
        await runtime.spawn(ctx.minion.id, spec('waiter', { waitFor: [worker.id], initialMessage: 'wait for worker' }));
        runtime.stopMinion(worker.id, 'paused for review');
        runtime.send(ctx.minion.id, 'user', 'premature delivery');
      } else if (ctx.minion.name === 'paused-worker') {
        signalWorkerStarted();
        await new Promise<void>(resolve => {
          if (ctx.signal.aborted) resolve();
          else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      return {};
    },
  }, { maxDeadlockWakeups: 0 });

  const root = await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'stopped');
  assert.match(result.reason ?? '', /stalled/);
  assert.equal(runtime.get('waiter').status, 'waiting');
  assert.equal(runtime.get(root.id).status, 'idle');
});

test('multi-recipient send validates all targets before delivering any message', async () => {
  let runtime!: Runtime;
  runtime = makeRuntime({
    async run(ctx) {
      if (ctx.minion.name === 'root') {
        const child = await runtime.spawn(ctx.minion.id, spec('standby-child', {
          start: 'standby',
          initialMessage: undefined,
        }));
        await assert.rejects(
          ctx.invoke('send', { to: [child.id, 'missing-member'], content: 'do not partially deliver' }),
          /Unknown minion|unknown minion/i,
        );
        assert.equal(runtime.get(child.id).status, 'idle');
        runtime.send(ctx.minion.id, 'user', 'atomic send verified');
      }
      return {};
    },
  });

  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'atomic send verified');
});

test('wait rejects unrelated members until a mailbox connection exists', async () => {
  let runtime!: Runtime;
  runtime = makeRuntime({
    async run(ctx) {
      if (ctx.minion.name === 'root') {
        const a = await runtime.spawn(ctx.minion.id, spec('a', { start: 'standby', initialMessage: undefined }));
        const b = await runtime.spawn(ctx.minion.id, spec('b', { start: 'standby', initialMessage: undefined }));
        assert.throws(
          () => runtime.wait(a.id, [b.id]),
          /unrelated member/i,
        );
        runtime.connect(ctx.minion.id, a.id, b.id);
        assert.equal(runtime.wait(a.id, [b.id]).waiting, false);
        runtime.send(ctx.minion.id, 'user', 'wait topology verified');
      }
      return {};
    },
  });

  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'wait topology verified');
});
