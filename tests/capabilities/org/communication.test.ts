import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrgCapabilities } from '../../../src/capabilities/org/index.js';
import { Runtime } from '../../../src/core/runtime/index.js';
import type { CapabilityContext, RuntimePort } from '../../../src/core/types/index.js';

test('send only queues a message; sleep is an explicit wake-ending capability', async () => {
  const calls: unknown[][] = [];
  const runtime = {
    list: () => [],
    get: (id: string) => ({ id, name: id, status: 'idle' }),
    sendMany: (...args: unknown[]) => { calls.push(args); },
    sleep: (actorId: string) => { calls.push(['sleep', actorId]); return { sleeping: true as const, wakeId: 7 }; },
  } as unknown as RuntimePort;
  const context: CapabilityContext = {
    minionId: 'sender', workspace: '.', signal: new AbortController().signal, emit: () => {}, runtime,
  };
  const caps = createOrgCapabilities();
  const send = caps.find(cap => cap.name === 'send')!;
  const sleep = caps.find(cap => cap.name === 'sleep')!;

  assert.equal(send.parameters.properties && (send.parameters.properties as Record<string, unknown>).yield, undefined);
  await assert.rejects(send.execute({ toId: 'peer', content: 'unsent' }, context), /recipient/);
  const result = await send.execute({ to: 'peer', toIds: ['other'], content: 'hello', yield: true }, context) as Record<string, unknown>;
  assert.equal(result.queued, true);
  assert.equal(result.yielding, undefined);
  assert.deepEqual(calls[0], ['sender', ['peer'], 'hello', undefined, undefined]);

  assert.deepEqual(await sleep.execute({}, context), { sleeping: true, wakeId: 7 });
  assert.deepEqual(calls[1], ['sleep', 'sender']);
  assert.equal(sleep.parameters.type, 'object');
  assert.deepEqual(sleep.parameters.required, []);
});

test('configure.addContacts connects either managed endpoint bidirectionally without sharing user access implicitly', async () => {
  const capabilities = createOrgCapabilities();
  const runtime = new Runtime({ workspace: '.', capabilities, limits: { maxConcurrent: 1 }, runner: {
    async run(ctx) {
      const add = (member: string, ...addContacts: string[]) => ctx.invoke('configure', { member, patch: { addContacts } });
      if (ctx.minion.name === 'root') {
        await add('child', 'user');
      } else {
        await assert.rejects(add('manager', 'user'), /cannot delegate/);
        await assert.rejects(add('outside', 'other'), /does not manage/);
        await assert.rejects(add('child', 'other', 'missing'), /Unknown minion/);
        await add('manager', 'outside');
        await add('child', 'outside', runtime.get('outside').id);
      }
      await ctx.invoke('sleep', {});
      return {};
    },
  } });
  const base = { model: 'm', instructions: 'test' };
  const root = await runtime.start({ ...base, name: 'root', capabilities: capabilities.map(({ name }) => ({ name, delegable: true })) });
  const [manager, child, outside, other] = await runtime.spawnTeam(root.id, [
    { ...base, name: 'manager', capabilities: [{ name: 'configure', delegable: false }] },
    { ...base, name: 'child', manager: 'manager', start: 'standby' },
    { ...base, name: 'outside', start: 'standby' }, { ...base, name: 'other', start: 'standby' },
  ], { linkPeers: false });
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(runtime.get(manager!.id).contacts?.sort(), [root.id, child!.id, outside!.id].sort());
  assert.deepEqual(runtime.get(child!.id).contacts?.sort(), [manager!.id, 'user', outside!.id].sort());
  assert.deepEqual(runtime.get(outside!.id).contacts?.sort(), [root.id, manager!.id, child!.id].sort());
  assert.deepEqual(runtime.get(other!.id).contacts, [root.id]);
});

test('wait describes normal wake completion, not assistant reply collection', () => {
  const wait = createOrgCapabilities().find(cap => cap.name === 'wait')!;
  assert.equal(wait.description, 'Pause until members finish with sleep. Messages do not end the wait.');
  assert.doesNotMatch(wait.description, /reply/i);
});

test('wait uses members only and defaults to children for an empty list', async () => {
  const wait = createOrgCapabilities().find(cap => cap.name === 'wait')!;
  const runtime = { wait: (_actor: string, targets?: string[]) => targets } as unknown as RuntimePort;
  const ctx = { minionId: 'caller', runtime } as CapabilityContext;
  assert.deepEqual(await wait.execute({ members: [' peer '] }, ctx), ['peer']);
  assert.equal(await wait.execute({ members: [], minionIds: ['legacy'] }, ctx), undefined);
  assert.equal(await wait.execute({}, ctx), undefined);
  await assert.rejects(wait.execute({ members: [''] }, ctx), /members/);
  await assert.rejects(wait.execute({ mode: false }, ctx), /mode/);
});

test('restore rejects empty paths and retired targets before touching files and preserves path spelling', async () => {
  const restores: Array<string[] | undefined> = [];
  let resets = 0;
  const restore = createOrgCapabilities({
    capture: async () => 's', diff: async () => '',
    restore: async (_id, _signal, paths) => { restores.push(paths); },
  }).find(c => c.name === 'restore')!;
  const runtime = {
    get: (id: string) => ({ id, parentId: 'root', status: id === 'gone' ? 'retired' : 'running' }),
    resetHistory: () => { resets++; },
  } as unknown as RuntimePort;
  const context: CapabilityContext = {
    minionId: 'root', workspace: '.', signal: new AbortController().signal, emit: () => {}, runtime,
  };
  const args = { snapshotId: 's', lesson: 'retry' };
  await assert.rejects(restore.execute({ ...args, paths: [] }, context), /nonempty/);
  await assert.rejects(restore.execute({ ...args, targetId: 'gone' }, context), /retired/);
  assert.deepEqual(restores, []);
  assert.equal(resets, 0);
  await restore.execute({ ...args, paths: [' leading-space.txt'] }, context);
  assert.deepEqual(restores, [[' leading-space.txt']]);
  assert.equal(resets, 1);
});
