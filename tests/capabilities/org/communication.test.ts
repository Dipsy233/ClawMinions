import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrgCapabilities } from '../../../src/capabilities/org/index.js';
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
  const result = await send.execute({ to: 'peer', content: 'hello', yield: true }, context) as Record<string, unknown>;
  assert.equal(result.queued, true);
  assert.equal(result.yielding, undefined);
  assert.deepEqual(calls[0], ['sender', ['peer'], 'hello', undefined, undefined]);

  assert.deepEqual(await sleep.execute({}, context), { sleeping: true, wakeId: 7 });
  assert.deepEqual(calls[1], ['sleep', 'sender']);
  assert.equal(sleep.parameters.type, 'object');
  assert.deepEqual(sleep.parameters.required, []);
});

test('wait describes normal wake completion, not assistant reply collection', () => {
  const wait = createOrgCapabilities().find(cap => cap.name === 'wait')!;
  assert.match(wait.description, /normally finish a wake/);
  assert.doesNotMatch(wait.description, /reply/i);
});

test('wait ignores empty members placeholders without discarding legacy targets', async () => {
  const wait = createOrgCapabilities().find(cap => cap.name === 'wait')!;
  const runtime = { wait: (_actor: string, targets?: string[]) => targets } as unknown as RuntimePort;
  const ctx = { minionId: 'caller', runtime } as CapabilityContext;
  assert.deepEqual(await wait.execute({ members: [], minionIds: [' peer '] }, ctx), ['peer']);
  assert.deepEqual(await wait.execute({ members: ['current'], minionIds: ['legacy'] }, ctx), ['current']);
  assert.equal(await wait.execute({ members: [], minionIds: [] }, ctx), undefined);
  await assert.rejects(wait.execute({ members: [''], minionIds: ['legacy'] }, ctx), /members/);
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
