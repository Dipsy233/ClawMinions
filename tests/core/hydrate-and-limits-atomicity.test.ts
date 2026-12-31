import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { JsonObject, MinionSpec, RuntimeOptions } from '../../src/core/types/index.js';

const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' });
const spec = (name: string): MinionSpec => ({ name, model: 'old', instructions: name,
  capabilities: capabilities.map(({ name }) => ({ name, delegable: true })) });
const options: RuntimeOptions = { workspace: '.', capabilities, runner: { async run(ctx) {
  await ctx.invoke('sleep', {});
  return {};
} } };

test('hydrate validates IDs and parent chains before restoring an out-of-order team', () => {
  const rootId = 'minion-0';
  const root = { ...spec('root'), id: rootId, status: 'idle', history: [] };
  const manager = { ...spec('manager'), id: 'minion-1', parentId: rootId, status: 'retired', history: [] };
  const leaf = { ...spec('leaf'), id: 'minion-2', parentId: manager.id, status: 'idle', history: [] };
  const hydrate = (...minions: unknown[]) => Runtime.hydrate({ rootId, minions, status: 'stopped' }, options);
  assert.throws(() => hydrate(leaf, manager), /missing root minion/);
  assert.throws(() => hydrate(root, manager, { ...leaf, id: manager.id }), /duplicate minion id/);
  assert.throws(() => hydrate(root, { ...leaf, id: '' }), /missing minion id/);
  assert.throws(() => hydrate(root, leaf), /unknown parentId/);
  assert.throws(() => hydrate(root, { ...leaf, parentId: leaf.id }), /parentId cycle/);
  assert.throws(() => hydrate(root, leaf, { ...manager, parentId: leaf.id }), /parentId cycle/);
  const rt = hydrate(leaf, manager, root);
  assert.equal(rt.get(leaf.id).parentId, manager.id);
  assert.equal(rt.get(manager.id).status, 'retired');
});

test('updateConfig rejects an invalid limit without publishing model changes and persists a valid patch atomically', async () => {
  const snapshots: JsonObject[] = [];
  const observed: Array<[number, string[]]> = [];
  const rt = new Runtime({ ...options, validModels: ['old'], limits: { maxConcurrent: 1 },
    persistState: snapshot => { snapshots.push(snapshot); },
    telemetry: { emit(event) {
      if (event.type === 'minion.configured') observed.push([rt.getLimits().maxConcurrent, rt.list().map(m => m.model)]);
    } },
  });
  const root = await rt.start(spec('root'));
  const before = rt.getLimits();
  const profile = { defaultModel: 'new', validModels: ['new'] };
  assert.throws(() => rt.updateConfig({ ...profile, limits: { maxTokens: 99, maxConcurrent: 0 } }), /maxConcurrent/);
  await nextTick();
  assert.equal(snapshots.length, 1);
  assert.deepEqual(observed, []);
  assert.deepEqual(rt.getLimits(), before);
  assert.equal(rt.get(root.id).model, 'old');
  await rt.spawn(root.id, spec('child')); // The original validModels list still applies.
  rt.updateConfig({ ...profile, limits: { maxConcurrent: 2 } });
  assert.deepEqual(observed, [[2, ['new', 'new']], [2, ['new', 'new']]]);
  await nextTick();
  assert.deepEqual(snapshots.at(-1)?.limits, rt.getLimits());
  assert.deepEqual(Runtime.hydrate(snapshots.at(-1)!, options).list().map(m => m.model), ['new', 'new']);
  rt.updateConfig({ limits: { maxTokens: 200 } });
  await nextTick();
  assert.deepEqual(snapshots.at(-1)?.limits, { ...before, maxConcurrent: 2, maxTokens: 200, warnTokens: 160 });
});

test('live updates and hydration prefer exact model aliases, then the first case-insensitive match', () => {
  const rootId = 'minion-0';
  const minions = ['fast', 'FaSt', 'removed', 'legacy'].map((model, i) => ({
    ...spec(`member${i}`), id: `minion-${i}`, model, parentId: i ? rootId : undefined,
    status: i === 3 ? 'retired' : 'idle', history: [],
  }));
  const snapshot = { rootId, minions, status: 'stopped' };
  const profile = { validModels: ['FAST', 'fast', 'new'], defaultModel: 'new' };
  const models = (rt: Runtime) => rt.list().map(m => m.model);
  const rt = Runtime.hydrate(snapshot, options);
  rt.updateConfig(profile);
  assert.deepEqual(models(rt), ['fast', 'FAST', 'new', 'legacy']);
  assert.deepEqual(models(Runtime.hydrate(snapshot, { ...options, ...profile })), models(rt));
  const missingDefault = Runtime.hydrate(snapshot, { ...options, ...profile, defaultModel: 'unknown' });
  assert.equal(missingDefault.get('member2').model, 'removed');

  rt.updateConfig({ validModels: [], defaultModel: 'root-only' });
  assert.deepEqual(models(rt), ['root-only', 'FAST', 'new', 'legacy']);
  rt.updateConfig({ defaultModel: 'all', syncAllModels: true });
  assert.deepEqual(models(rt), ['all', 'all', 'all', 'legacy']);
});

test('Runner gets independent model aliases, hints and skill entries on every live config read', async () => {
  const catalog = (label: string) => ({
    validModels: ['old', label], modelHints: { old: label }, availableSkills: [{ name: 'skill', description: label }],
  });
  const observed: unknown[] = [];
  const rt = new Runtime({ ...options, ...catalog('initial'), runner: { async run(ctx) {
    for (const label of ['initial', 'updated']) {
      if (label === 'updated') rt.updateConfig(catalog(label));
      ctx.availableModels!.pop();
      const hints = ctx.modelHints!;
      const skills = ctx.availableSkills!;
      hints.old = 'changed';
      skills[0]!.description = 'changed';
      skills.pop();
      observed.push({ validModels: ctx.availableModels, modelHints: ctx.modelHints, availableSkills: ctx.availableSkills });
    }
    rt.updateConfig({ validModels: [], modelHints: {}, availableSkills: [] });
    observed.push(ctx.availableModels, ctx.modelHints, ctx.availableSkills);
    await ctx.invoke('sleep', {});
    return {};
  } } });
  await rt.start(spec('root'));
  assert.equal((await rt.run()).status, 'completed');
  assert.deepEqual(observed, [catalog('initial'), catalog('updated'), undefined, undefined, undefined]);
});

test('raising maxConcurrent starts queued work without another message or a wake finishing', async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const order: string[] = [];
  const rt = new Runtime({ ...options, limits: { maxConcurrent: 1 }, runner: { async run(ctx) {
    order.push(ctx.minion.name);
    if (ctx.minion.name === 'root') await held;
    await ctx.invoke('sleep', {});
    return {};
  } } });
  const root = await rt.start(spec('root'));
  await rt.spawn(root.id, spec('child'));
  const completion = rt.run();
  try {
    await nextTick();
    assert.deepEqual(order, ['root']);
    rt.updateConfig({ limits: { maxConcurrent: 2 } });
    await nextTick();
    assert.deepEqual(order, ['root', 'child']);
  } finally {
    release();
    await completion;
  }
  assert.equal((await completion).status, 'completed');
});

test('throwing onCreated rolls back the whole batch, mailbox links, usage and gate before publication', async () => {
  const events: string[] = [];
  let saved!: JsonObject;
  const rt = new Runtime({ ...options, limits: { maxMinions: 3 },
    persistState: state => { saved = state; }, telemetry: { emit: event => { events.push(event.type); } },
  });
  const root = await rt.start(spec('root'));
  const gate = { protectedPaths: ['keep'] };
  rt.setGate(root.id, gate);
  const before = rt.list();
  events.length = 0;
  const exposed: string[] = [];
  const team = [spec('first'), { ...spec('second'), waitFor: ['first'] }];
  await assert.rejects(rt.spawnTeam(root.id, team, { gate: null, onCreated(id, index) {
    exposed.push(id);
    if (index === 1) throw new Error('registration failed');
  } }), /registration failed/);
  assert.equal(exposed.length, 2);
  assert.deepEqual(rt.getGate(), gate);
  assert.deepEqual(rt.list(), before);
  assert.deepEqual(events, []);
  const retry = await rt.spawnTeam(root.id, team);
  assert.ok(retry.every(m => !exposed.includes(m.id)));
  assert.deepEqual(Object.keys(saved.usageByMinion as JsonObject), [root.id, ...retry.map(m => m.id)]);
  assert.equal((await rt.run()).status, 'completed');
});
