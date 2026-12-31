import test from 'node:test';
import assert from 'node:assert/strict';
import { Runtime } from '../../src/core/runtime/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import type { Capability, JsonObject, MinionSpec, Runner, RuntimeEvent, RuntimePort } from '../../src/core/types/index.js';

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
      await ctx.invoke('sleep', {});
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

test('file deltas are full, per-recipient event evidence and never modify message text', async () => {
  const events: RuntimeEvent[] = [];
  const paths = ['one, two.ts', ...Array.from({ length: 9 }, (_, i) => `${i}.ts`)];
  let reads = 0;
  const runtime = new Runtime({
    workspace: '.', capabilities, runner: { run: async () => ({}) },
    telemetry: { emit: event => events.push(event) },
    touchedFiles: () => { reads++; return [...paths, paths[0]!]; },
  });
  const root = await runtime.start(spec('root'));
  const worker = await runtime.spawn(root.id, spec('worker'));
  events.length = 0;
  reads = 0;
  runtime.sendMany(root.id, ['user', worker.id], 'one, two.ts');
  assert.equal(reads, 1, 'sample the tracker once for the whole broadcast');
  runtime.sendMany(root.id, ['user', worker.id], 'draft', undefined, { preserveContent: true });
  runtime.send(root.id, worker.id, 'more');
  runtime.send(root.id, worker.id, 'done');
  const fromRoot = events.filter(event => event.minionId === root.id);
  for (const type of ['mailbox.send', 'user.message']) {
    const user = fromRoot.filter(event => event.type === type && (type === 'user.message' || event.data?.to === 'user'));
    assert.deepEqual(user.map(e => e.data?.touchedFiles), [paths, undefined]);
    assert.deepEqual(user.map(e => e.data?.content), ['one, two.ts', 'draft']);
  }
  const peer = events.filter(event => event.type === 'mailbox.send' && event.data?.to === worker.id);
  assert.deepEqual(peer.map(e => e.data?.content), ['one, two.ts', 'draft', 'more', 'done']);
  assert.deepEqual(peer.map(e => e.data?.touchedFiles), [paths, undefined, undefined, undefined]);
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
          assert.deepEqual(ctx.messages.slice(0, 4).map(m => m.content), ['verify', 'progress report', 'peer update', 'user update']);
          assert.ok(!ctx.messages.some(message => message.content.includes('worker final result')));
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
  runtime.send('root', 'verifier', 'peer update');
  runtime.sendFromUser('user update', 'verifier');
  assert.equal(verifierWokeAfterWorker, false);
  assert.equal(runtime.get('verifier').status, 'waiting');
  assert.equal(events.some(event => event.type === 'wait.settled'), false);

  releaseWorker();
  const result = await run;
  assert.equal(result.status, 'completed');
  assert.equal(verifierWokeAfterWorker, true);
  assert.equal(events.filter(event => event.type === 'wait.settled').length, 1);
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
        await ctx.invoke('sleep', {});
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

test('a progress message cannot turn an unresolved runner limit into completion', async () => {
  for (const yieldReason of ['max_steps', 'stalled', 'error_loop'] as const) {
    const events: RuntimeEvent[] = [];
    const runtime = new Runtime({ workspace: '.', capabilities, limits: { maxDeadlockWakeups: 0 },
      telemetry: { emit: event => { events.push(event); } },
      runner: { async run(ctx) {
        await ctx.invoke('send', { to: 'user', content: 'progress' });
        return { yieldReason };
      } },
    });
    await runtime.start(spec('root'));
    assert.equal((await runtime.run()).status, 'stopped');
    assert.ok(events.some(e => e.type === 'user.message'));
    assert.ok(events.some(e => e.type === 'minion.wake.end' && e.data?.reason === yieldReason));
    assert.ok(!events.some(e => e.type === 'runtime.complete' || e.type === 'minion.sleep'));
  }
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
        await ctx.invoke('sleep', {});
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
        await ctx.invoke('configure', { member: a.id, patch: { addContacts: [b.id] } });
        assert.equal(runtime.wait(a.id, [b.id]).waiting, false);
        runtime.send(ctx.minion.id, 'user', 'wait topology verified');
        await ctx.invoke('sleep', {});
      }
      return {};
    },
  });

  await runtime.start(spec('root'));
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'wait topology verified');
});

test('batch hire rejects a manager cycle before creation and accepts shared forward chains', async () => {
  const runtime = makeRuntime({ async run() { return {}; } });
  const root = await runtime.start(spec('root'));
  const reports = [spec('left', { manager: 'mid' }), spec('right', { manager: 'mid' }), spec('mid', { manager: 'top' })];
  await assert.rejects(runtime.spawnTeam(root.id, [...reports, spec('top', { manager: 'mid' })]),
    /Cyclic manager relationship involving "mid"/);
  assert.deepEqual(runtime.list(), [root]);

  const team = await runtime.spawnTeam(root.id, [...reports, spec('top', { manager: root.id })], { linkPeers: false });
  const mid = runtime.get('mid').id;
  assert.deepEqual(team.map(m => m.parentId), [mid, mid, runtime.get('top').id, root.id]);
});

test('hire and configure validate initialMessage before mutating team state', async () => {
  let runtime!: Runtime;
  runtime = makeRuntime({
    async run(ctx) {
      const members = [spec('valid'), { ...spec('invalid'), initialMessage: 42 }];
      await assert.rejects(runtime.spawnTeam(ctx.minion.id, members as MinionSpec[]), /initialMessage/);
      await assert.rejects(ctx.invoke('hire', { members }), /initialMessage/);
      await assert.rejects(ctx.invoke('hire', { members: [] }), /nonempty array/);
      await assert.rejects(ctx.invoke('hire', spec('flat')), /nonempty array/);
      await assert.rejects(ctx.invoke('spawn', { members }), /not held/);
      await assert.rejects(ctx.invoke('spawn_team', { members }), /not held/);
      await assert.rejects(ctx.invoke('connect', { leftId: 'root', rightId: 'user' }), /not held/);
      assert.deepEqual(runtime.list().map(m => m.name), ['root']);
      const standby = await runtime.spawn(ctx.minion.id, spec('standby', { start: 'standby', initialMessage: undefined }));
      await assert.rejects(ctx.invoke('configure', {
        member: 'standby', patch: { name: 'renamed', waitFor: ['root'], initialMessage: 42 },
      }), /initialMessage/);
      assert.deepEqual(runtime.get(standby.id), standby);
      await ctx.invoke('send', { to: 'user', content: 'checked' });
      await ctx.invoke('sleep', {});
      return {};
    },
  });
  await runtime.start(spec('root'));
  assert.equal((await runtime.run()).status, 'completed');
});

test('hire accepts redundant sleep grants but cannot inject runtime state or delegate extra authority', async () => {
  const runtime = makeRuntime({ async run(ctx) {
    const injected = { standby: false, lastError: 'forged', note: 'forged', compact: { summary: 'forged' } };
    const worker = { ...spec('worker', { capabilities: [] }), ...injected };
    const elevated = { ...worker, capabilities: [{ name: 'org.sleep', delegable: true }] };
    await assert.rejects(ctx.invoke('hire', { members: [elevated], sharedCapabilities: ['sleep'] }), /not delegable.*sleep/);
    await assert.rejects(ctx.invoke('hire', { members: [elevated] }), /not delegable.*sleep/);
    for (const name of ['individual', 'shared']) {
      const member = { ...worker, name, start: 'standby', initialMessage: undefined, metadata: { key: 'kept' },
        capabilities: [{ name: 'sleep', deferred: true }] };
      await ctx.invoke('hire', { members: [member], sharedCapabilities: name === 'shared' ? ['org.sleep'] : [] });
      const created = runtime.get(name);
      assert.deepEqual(created.capabilities, [{ name: 'sleep', delegable: false }]);
      await assert.rejects(ctx.invoke('configure', { member: name, patch: { addCapabilities: elevated.capabilities } }), /not delegable.*sleep/);
      assert.equal(created.standby, true);
      assert.equal(created.note, undefined);
      assert.equal(created.lastError, undefined);
      assert.equal(created.compact, undefined);
      assert.deepEqual(created.metadata, { key: 'kept' });
    }
    await ctx.invoke('send', { to: 'user', content: 'checked' });
    await ctx.invoke('sleep', {});
    return {};
  } });
  await runtime.start(spec('root', { capabilities: grants.map(g => ({ ...g, delegable: g.name !== 'sleep' })) }));
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal(runtime.list().length, 3);
});

test('hire alone permits recruitment but not onward grants; sleep survives empty grants and replacement', async () => {
  const slept: string[] = [];
  const runtime = makeRuntime({ async run(ctx) {
    const { name } = ctx.minion;
    const member = { model: 'm', instructions: 'test' };
    if (name === 'root') {
      await ctx.invoke('hire', { members: [
        { ...member, name: 'manager', capabilities: ['hire'] }, { ...member, name: 'empty', capabilities: [] },
      ] });
      await ctx.invoke('send', { to: 'user', content: 'checked' });
      await ctx.invoke('configure', { member: 'root', patch: { capabilities: [] } });
    } else if (name === 'manager') {
      const leaf = { ...member, name: 'leaf' };
      await assert.rejects(ctx.invoke('hire', { members: [{ ...leaf, capabilities: ['hire'] }] }), /not delegable.*hire/);
      await assert.rejects(ctx.invoke('hire', { members: [{ ...leaf, capabilities: ['send'] }] }), /not delegable.*send/);
      await assert.rejects(ctx.invoke('hire', { members: [{ ...leaf, contacts: ['user'] }] }), /cannot delegate/);
      await ctx.invoke('hire', { members: [leaf] });
    }
    assert.deepEqual(ctx.capabilities.map(c => c.name), name === 'manager' ? ['hire', 'sleep'] : ['sleep']);
    if (name !== 'manager') {
      await assert.rejects(ctx.invoke('hire', { members: [{ ...member, name: 'blocked' }] }), /Capability not held: hire/);
    }
    await assert.rejects(ctx.invoke('send', { to: 'user', content: 'denied' }), /Capability not held/);
    await ctx.invoke('sleep', {});
    slept.push(name);
    return {};
  } }, { maxDeadlockWakeups: 0, maxTurns: 8 });
  await runtime.start(spec('root', { capabilities: grants.filter(g => g.name !== 'sleep') }));
  assert.equal((await runtime.run()).status, 'completed', runtime.get('root').lastError);
  assert.deepEqual(slept.sort(), ['empty', 'leaf', 'manager', 'root']);
  for (const member of runtime.list()) {
    assert.deepEqual(member.capabilities.filter(g => g.name === 'sleep'), [{ name: 'sleep', delegable: false }]);
  }
});

test('default send survives recursive creation and replacement without conferring delegation or contacts', async () => {
  const send = { name: 'send', delegable: false };
  const elevated = [{ name: 'org.send', delegable: true }];
  const leaf = { name: 'leaf', model: 'm', instructions: 'test', start: 'standby' };
  const runtime = new Runtime({ workspace: '.', capabilities, defaultSend: true, runner: { async run(ctx) {
    if (ctx.minion.name === 'root' && ctx.messages[0]?.from === 'user') {
      await ctx.invoke('hire', { members: [{ ...leaf, name: 'manager', start: 'now', capabilities: ['hire', 'configure'] }] });
    } else if (ctx.minion.name === 'root') {
      await ctx.invoke('send', { to: 'user', content: ctx.messages[0]!.content });
    } else {
      await assert.rejects(ctx.invoke('hire', { members: [{ ...leaf, capabilities: elevated }] }), /not delegable.*send/);
      await assert.rejects(ctx.invoke('hire', { sharedCapabilities: ['send'], members: [{ ...leaf, capabilities: elevated }] }), /not delegable.*send/);
      await assert.rejects(ctx.invoke('hire', { members: [{ ...leaf, contacts: ['user'] }] }), /cannot delegate/);
      await ctx.invoke('hire', { members: [leaf] });
      await ctx.invoke('hire', { linkPeers: false, members: [
        { ...leaf, name: 'peer', capabilities: [{ name: 'org__send', deferred: true }, { ...send, deferred: true }] },
        { ...leaf, name: 'empty', capabilities: [] },
      ] });
      await ctx.invoke('configure', { member: 'leaf', patch: { capabilities: [] } });
      await assert.rejects(ctx.invoke('configure', { member: 'manager', patch: { capabilities: elevated } }), /not delegable.*send/);
      await assert.rejects(ctx.invoke('configure', { member: 'leaf', patch: { addCapabilities: elevated } }), /not delegable.*send/);
      await assert.rejects(ctx.invoke('send', { to: 'user', content: 'blocked' }), /not connected/);
      await ctx.invoke('send', { to: 'root', content: 'checked' });
    }
    await ctx.invoke('sleep', {});
    return {};
  } }, limits: { maxDeadlockWakeups: 0 } });
  const root = await runtime.start(spec('root'));
  assert.deepEqual(root.capabilities.filter(g => g.name === 'send'), [{ ...send, delegable: true }]);
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(runtime.getUserMessages().map(m => m.content), ['checked']);
  for (const name of ['manager', 'leaf', 'peer', 'empty']) {
    const member = runtime.get(name);
    assert.deepEqual(member.capabilities.filter(g => g.name === 'send'), [send]);
    assert.ok(!member.contacts?.includes('user'));
  }
  assert.deepEqual(runtime.get('peer').contacts, [runtime.get('manager').id]);
});

test('hydrate merges legacy spawn grants into hire and keeps links without upgrading connect to configure', () => {
  const rootId = 'minion-0';
  const runtime = Runtime.hydrate({ rootId, status: 'completed', minions: [
    { ...spec('root', { capabilities: [{ name: 'spawn', delegable: false }, { name: 'spawn_team', delegable: true },
      { name: 'connect', delegable: true }] }), id: rootId, status: 'idle', history: [] },
    { ...spec('old', { capabilities: [{ name: 'org.spawn_team', delegable: false, deferred: true },
      { name: 'org__spawn', delegable: false, deferred: true }, { name: 'org__connect', delegable: false }] }), id: 'minion-1', parentId: rootId, contacts: [rootId, 'user'], status: 'idle', history: [] },
  ] }, { workspace: '.', capabilities, runner: { run: async () => ({}) } });
  const sleep = { name: 'sleep', delegable: false };
  assert.deepEqual(runtime.get('root').capabilities, [{ name: 'hire', delegable: true }, sleep]);
  assert.deepEqual(runtime.get('old').capabilities, [{ name: 'hire', delegable: false, deferred: true }, sleep]);
  assert.deepEqual(runtime.get('old').contacts, [rootId, 'user']);
  // A host's unrelated custom tool named hire is not a migration target.
  const custom: Capability = { name: 'hire', parameters: {}, description: 'custom', execute: async () => ({}) };
  assert.throws(() => Runtime.hydrate({ rootId, status: 'completed', minions: [
    { ...spec('root', { capabilities: [{ name: 'spawn_team', delegable: true }] }), id: rootId, status: 'idle' },
  ] }, { workspace: '.', capabilities: [custom], runner: { run: async () => ({}) } }), /Unknown capability: spawn_team/);
});

test('legacy coordination runs still require explicit send on restore, creation and replacement', async () => {
  const rootId = 'minion-0';
  const runtime = Runtime.hydrate({ rootId, status: 'completed', minions: [
    { ...spec('root'), id: rootId, metadata: { toolView: 'coordination' }, status: 'idle', history: [] },
    { ...spec('old', { capabilities: [] }), id: 'minion-1', parentId: rootId, contacts: [rootId], status: 'idle', history: [] },
  ] }, { workspace: '.', capabilities, defaultSend: true, runner: { async run(ctx) {
    await ctx.invoke('configure', { member: 'old', patch: { capabilities: [] } });
    await ctx.invoke('hire', { members: [{ name: 'fresh', model: 'm', instructions: 'test', start: 'standby' }] });
    await ctx.invoke('send', { to: 'user', content: 'checked' });
    await ctx.invoke('sleep', {});
    return {};
  } } });
  assert.ok(!runtime.get('old').capabilities.some(g => g.name === 'send'));
  assert.equal((await runtime.continueRun('resume')).status, 'completed');
  for (const name of ['old', 'fresh']) assert.ok(!runtime.get(name).capabilities.some(g => g.name === 'send'));
});

test('default send never grants a custom tool by name or alias', async () => {
  const custom: Capability = { name: 'send', description: 'Custom', parameters: {}, execute: async () => assert.fail('not granted') };
  for (const tools of [[], [custom], [{ ...custom, name: 'other', aliases: ['send'] }]]) {
    const runtime = new Runtime({ workspace: '.', capabilities: tools, defaultSend: true, runner: { run: async () => ({}) } });
    const root = await runtime.start(spec('root', { capabilities: [] }));
    assert.deepEqual(root.capabilities, []);
    assert.throws(() => runtime.send(root.id, 'user', 'blocked'), /Capability not held: send/);
  }
});

test('hydrate restores missing and deferred sleep while preserving other grants and contact boundaries', async () => {
  const rootId = 'minion-0';
  const deferred = { name: 'members', delegable: false, deferred: true };
  const runtime = Runtime.hydrate({ rootId, status: 'completed', minions: [
    { ...spec('root', { capabilities: [{ name: 'send', delegable: false }] }), id: rootId, status: 'idle', history: [] },
    { ...spec('worker', { capabilities: [deferred, { name: 'org.sleep', delegable: true, deferred: true }] }),
      id: 'minion-1', parentId: rootId, status: 'idle', contacts: [rootId], history: [] },
    { id: 'minion-2', parentId: rootId, name: 'legacy', instructions: 'test', model: 'm', status: 'idle', history: [] },
  ] }, { workspace: '.', capabilities, runner: { async run(ctx) {
    if (ctx.minion.id === rootId) {
      await ctx.invoke('send', { to: 'worker', content: 'resume' });
      await ctx.invoke('send', { to: 'user', content: 'resumed' });
    } else assert.deepEqual(ctx.capabilities.map(c => c.name), ['sleep']);
    await ctx.invoke('sleep', {});
    return {};
  } } });
  assert.equal((await runtime.continueRun('resume')).status, 'completed');
  assert.deepEqual(runtime.get('legacy').capabilities, [{ name: 'sleep', delegable: false }]);
  const worker = runtime.get('worker');
  assert.deepEqual(new Set(worker.capabilities), new Set([deferred, { name: 'sleep', delegable: true }]));
  assert.deepEqual(worker.contacts, [rootId]);
  assert.equal(worker.history.length, 1);
});

test('omitted grants give only registered built-in sleep, never a custom name or alias', async () => {
  const root = { name: 'root', model: 'm', instructions: 'test' };
  const standard = makeRuntime({ run: async () => ({}) });
  assert.deepEqual((await standard.start(root)).capabilities, [{ name: 'sleep', delegable: false }]);

  const custom: Capability = { name: 'sleep', description: 'Custom', parameters: {}, execute: async () => assert.fail('not granted') };
  for (const tools of [[], [custom], [{ ...custom, name: 'other', aliases: ['sleep'] }]]) {
    const runtime = new Runtime({ workspace: '.', capabilities: tools, runner: { async run(ctx) {
      assert.deepEqual(ctx.capabilities, []);
      await assert.rejects(ctx.invoke('sleep', {}), /Capability not held/);
      assert.throws(() => runtime.asPort().sleep(ctx.minion.id), /Capability not held/);
      runtime.stop('checked');
      return {};
    } } });
    if (!tools.length) {
      await assert.rejects(runtime.start({ ...root, capabilities: [{ name: 'sleep', delegable: false }] }), /Unknown capability: sleep/);
    }
    assert.deepEqual((await runtime.start(root)).capabilities, []);
    assert.equal((await runtime.run()).reason, 'checked');
  }
});

test('member handles cannot shadow current or future internal IDs', async () => {
  const runtime = makeRuntime({ run: async () => ({}) });
  const root = await runtime.start(spec('root'));
  await assert.rejects(runtime.spawn(root.id, spec(root.id)), /reserved/);
  await assert.rejects(runtime.spawnTeam(root.id, [spec('worker'), spec('minion-27')]), /reserved/);
  await assert.rejects(runtime.configure(root.id, root.id, { name: 'minion-1' }), /reserved/);
  assert.deepEqual(runtime.list(), [root]);
});

test('a manager can add grants without re-delegating unchanged tools and user contact', async () => {
  const runtime = makeRuntime({ async run(ctx) {
    if (ctx.minion.name === 'manager') {
      const configure = (member: string, patch: JsonObject) => ctx.invoke('configure', { member, patch });
      await configure('worker', { addCapabilities: ['org.list'], addContacts: ['peer'] });
      await assert.rejects(configure('worker', { addCapabilities: [{ name: 'org.send', delegable: true }] }), /not delegable/);
      await assert.rejects(configure('worker', { capabilities: [{ name: 'send', deferred: true }] }), /not delegable/);
      await assert.rejects(configure('worker', { addCapabilities: ['wait'] }), /not delegable/);
      await assert.rejects(configure('peer', { addContacts: ['user'] }), /cannot delegate/);
    } else await ctx.invoke('send', { to: 'user', content: 'done' });
    await ctx.invoke('sleep', {});
    return {};
  } }, { maxDeadlockWakeups: 0 });
  const root = await runtime.start(spec('root'));
  const standby = { manager: 'manager', start: 'standby' as const, initialMessage: undefined };
  await runtime.spawnTeam(root.id, [
    spec('manager', { capabilities: [
      { name: 'configure', delegable: false }, { name: 'members', delegable: true }, { name: 'sleep', delegable: false },
    ] }),
    spec('worker', { ...standby, contacts: ['user'], capabilities: [{ name: 'send', delegable: false }] }),
    spec('peer', { ...standby, capabilities: [] }),
  ], { linkPeers: false });
  const result = await runtime.run();
  assert.equal(result.status, 'completed', runtime.get('manager').lastError);
  assert.deepEqual(new Set(runtime.get('worker').capabilities), new Set([
    { name: 'members', delegable: false }, { name: 'send', delegable: false }, { name: 'sleep', delegable: false },
  ]));
  assert.deepEqual(new Set(runtime.get('worker').contacts), new Set([runtime.get('manager').id, 'user', runtime.get('peer').id]));
  assert.ok(!runtime.get('peer').contacts?.includes('user'));
});

test('switching all to any honors an earlier sleep even if that peer is queued again', async () => {
  const events: RuntimeEvent[] = [];
  const runtime = new Runtime({ workspace: '.', capabilities, limits: { maxConcurrent: 1 },
    telemetry: { emit(event) { events.push(event); } },
    runner: { async run(ctx) {
      if (ctx.minion.name === 'root') await ctx.invoke('send', { to: 'user', content: 'ready' });
      if (ctx.minion.name === 'b') {
        runtime.sendFromUser('again', 'a');
        assert.equal(runtime.get('a').status, 'queued');
        assert.equal(runtime.get('waiter').status, 'waiting');
        await runtime.configure('root', 'waiter', { waitMode: 'any' });
        assert.equal(runtime.get('waiter').status, 'queued');
        assert.deepEqual(events.find(e => e.type === 'wait.settled')?.data?.settledBy, [runtime.get('a').id]);
      }
      if (ctx.minion.name === 'waiter') {
        assert.equal(ctx.messages.filter(m => m.content === 'begin').length, 1);
      }
      await ctx.invoke('sleep', {});
      return {};
    } },
  });
  const root = await runtime.start(spec('root'));
  await runtime.spawnTeam(root.id, [spec('a'), spec('b'), spec('waiter', { waitFor: ['a', 'b'] })]);
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal(events.filter(e => e.type === 'wait.settled').length, 1);
});

test('capability runtime is caller-bound, wake-scoped, and cannot impersonate the user', async () => {
  let oldPort: RuntimePort | undefined;
  let probes = 0;
  const probe: Capability = {
    name: 'probe', description: 'Check the capability boundary', parameters: {},
    async execute(_, { minionId, runtime }) {
      probes++;
      assert.equal(runtime.sendFromUser, undefined);
      assert.throws(() => runtime.send(runtime.rootId, 'user', 'forged'), /another minion/);
      assert.throws(() => runtime.wait(runtime.rootId), /another minion/);
      assert.throws(() => runtime.sleep(runtime.rootId), /another minion/);
      assert.throws(() => runtime.send(minionId, 'user', 'not granted'), /Capability not held/);
      assert.deepEqual(runtime.get(runtime.rootId, { includeHistory: true }).history, []);
      if (oldPort) {
        assert.throws(() => oldPort!.list());
        assert.throws(() => oldPort!.sleep(minionId));
      }
      oldPort = runtime;
    },
  };
  const runtime = new Runtime({ workspace: '.', capabilities: [...capabilities, probe],
    runner: { async run(ctx) {
      if (ctx.minion.name === 'root') {
        if (!oldPort) await ctx.invoke('hire', { members: [{ name: 'child', model: 'm', instructions: 'test', capabilities: ['probe', 'sleep'] }] });
        await ctx.invoke('send', { to: 'user', content: 'ready' });
      } else {
        await ctx.invoke('probe', {});
      }
      await ctx.invoke('sleep', {});
      if (ctx.minion.name === 'child') assert.throws(() => oldPort!.sleep(ctx.minion.id));
      return { text: 'private' };
    } },
  });
  await runtime.start(spec('root', { capabilities: [...grants, { name: 'probe', delegable: true }] }));
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal((await runtime.continueRun('next wake', { targetIds: [runtime.rootId, runtime.get('child').id] })).status, 'completed');
  assert.equal(probes, 2);
});
