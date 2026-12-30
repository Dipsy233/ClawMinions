import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openBackend } from '../../src/backend/index.js';
import type { JsonObject, RuntimeEvent } from '../../src/core/types/index.js';

test('plugin and UI observers cannot rewrite peer notifications, replay, resume or run metadata', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-observers-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const configPath = join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'main', models: { main: { model: 'fixture', baseUrl: 'http://127.0.0.1:9/v1' } },
  }));
  const corruptEvent = (event: RuntimeEvent) => {
    if (event.type === 'runtime.start') event.data!.goal = 'wrong';
  };
  const corruptState = (state: JsonObject) => {
    state.goal = 'wrong';
    (state.minions as unknown[]).length = 0;
  };
  const goals: unknown[] = [];
  const observeEvent = (event: RuntimeEvent) => {
    if (event.type === 'runtime.start') goals.push(event.data?.goal);
  };
  const states: unknown[] = [];
  const observeState = (state: JsonObject) => {
    if (state.status === 'completed') states.push([state.runId, state.goal, (state.minions as unknown[]).length]);
  };
  const backend = await openBackend({
    workspace, configPath, bufferInitialEvents: true,
    plugins: [api => {
      api.setRunner(() => ({ async run(ctx) { await ctx.invoke('sleep', {}); return {}; } }));
      api.onEvent(async event => {
        corruptEvent(event);
        if (event.type === 'runtime.start') throw new Error('failed event hook');
      });
      api.onState(state => {
        corruptState(state);
        if (state.status === 'completed') throw new Error('failed state hook');
      });
      api.onEvent(observeEvent);
      api.onState(observeState);
    }],
  });
  t.after(() => backend.close());
  const { bridge } = backend;
  bridge.onRunEvent!(corruptEvent);
  bridge.onRunEvent!(observeEvent);
  bridge.onRunState!((_id, state) => corruptState(state));
  bridge.onRunState!((_id, state) => observeState(state));
  const { runId, runDir, completion } = await backend.submitGoal('original');
  assert.equal((await completion).status, 'completed');
  // The first focused subscriber receives cached events/state, even after completion.
  bridge.onEvent(async event => {
    observeEvent(event);
    corruptEvent(event);
    if (event.type === 'runtime.start') throw new Error('failed UI hook');
  });
  bridge.onState(state => { observeState(state); corruptState(state); });
  assert.deepEqual(goals, ['original', 'original', 'original']);
  assert.deepEqual(states, Array(3).fill([runId, 'original', 1]));
  const diagnostics = bridge.getResourceStatus!().plugins.flatMap(p => p.diagnostics.map(d => d.message));
  assert.ok(diagnostics.some(message => message.includes('failed event hook')));
  assert.ok(diagnostics.some(message => message.includes('failed state hook')));

  const first = await bridge.getRunSnapshot!(runId);
  corruptState(first.state!);
  for (const events of [first.events, bridge.getSessionReplayEvents!(runId)!, bridge.getRunEventsSince!(runId, 0)!]) {
    corruptEvent(events.find(e => e.type === 'runtime.start')!);
  }
  const next = await bridge.getRunSnapshot!(runDir);
  assert.equal(next.state?.goal, 'original');
  assert.equal((next.state?.minions as unknown[]).length, 1);
  assert.equal(next.events.find(e => e.type === 'runtime.start')!.data?.goal, 'original');
  await backend.close();
  const state = JSON.parse(await readFile(join(runDir, 'state.json'), 'utf8'));
  const meta = JSON.parse(await readFile(join(runDir, 'meta.json'), 'utf8'));
  const index = JSON.parse(await readFile(join(workspace, '.clawminions', 'runs-index.json'), 'utf8'));
  assert.equal(state.minions.length, 1);
  assert.equal(meta.minionCount, 1);
  assert.equal(index.runs[0].minions, 1);
  assert.deepEqual([state.goal, meta.goal, index.runs[0].goal], ['original', 'original', 'original']);
});
