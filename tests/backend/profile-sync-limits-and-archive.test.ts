import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ModelAdapter, ModelRequest, ModelResponse } from '../../src/core/types/index.js';
import type {
  ClawPlugin,
} from '../../src/plugins/index.js';
import type {
  CliRuntimeBridge,
} from '../../src/backend/contracts.js';
import { main } from '../../src/cli/index.js';
import {
  exportRunArchive,
  importRunArchive,
  listRecentRuns,
  type ClawRunArchiveV1,
} from '../../src/runs/index.js';

function createTempEnv(t: test.TestContext): Promise<{ root: string; workspace: string; globalDir: string }> {
  return mkdtemp(join(tmpdir(), 'claw-batch-a-')).then(async root => {
    const workspace = join(root, 'workspace');
    const globalDir = join(root, 'global-claw');
    await mkdir(workspace, { recursive: true });
    await mkdir(join(globalDir, 'models'), { recursive: true });
    t.after(async () => { await rm(root, { recursive: true, force: true }); });
    return { root, workspace, globalDir };
  });
}

test('switchModelProfile keeps matching aliases across live members and falls back unmatched aliases to defaultModel', async t => {
  const { workspace, globalDir } = await createTempEnv(t);
  const prevHome = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevHome;
  });

  await writeFile(
    join(globalDir, 'models', 'alpha.json'),
    JSON.stringify({
      defaultModel: 'fast',
      models: {
        fast: { protocol: 'openai-chat', model: 'alpha-fast', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' },
        worker: { protocol: 'openai-chat', model: 'alpha-worker', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' },
        legacyOnly: { protocol: 'openai-chat', model: 'alpha-legacy', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' },
      },
    }),
    'utf8',
  );
  await writeFile(
    join(globalDir, 'models', 'beta.json'),
    JSON.stringify({
      defaultModel: 'lead',
      models: {
        lead: { protocol: 'openai-chat', model: 'beta-lead', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'test' },
        worker: { protocol: 'openai-chat', model: 'beta-worker', baseUrl: 'http://127.0.0.1:2/v1', apiKey: 'test' },
      },
    }),
    'utf8',
  );
  await writeFile(join(globalDir, 'settings.json'), JSON.stringify({ activeModelProfile: 'alpha' }), 'utf8');

  const recordedModels: string[] = [];
  let spawnDone = false;
  const mockAdapter: ModelAdapter = {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      recordedModels.push(req.model);
      if (req.model === 'fast' && !spawnDone) {
        spawnDone = true;
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'tc-hire-1',
              name: 'hire',
              arguments: JSON.stringify({ members: [{
                name: 'helper',
                instructions: 'You are helper.',
                model: 'worker',
                capabilities: ['sleep'],
                initialMessage: 'verify your model and sleep',
              }, {
                name: 'scout',
                instructions: 'You are scout.',
                model: 'legacyOnly',
                capabilities: ['sleep'],
                initialMessage: 'verify your model and sleep',
              }] }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (req.model === 'fast') {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'tc-user',
              name: 'send',
              arguments: JSON.stringify({ to: ['user'], content: 'All done.' }),
            }, { id: 'tc-stop', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: { role: 'assistant', content: 'Worker finished.', toolCalls: [{ id: `tc-${req.model}`, name: 'sleep', arguments: '{}' }] },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  const plugin: ClawPlugin = api => {
    api.setModelAdapter(() => mockAdapter);
  };
  let capturedRunId = '';
  let capturedRunDir = '';
  let syncedMinionsAfterSwitch: Array<{ name: string; model: string }> = [];
  let persistedMinionsAfterSwitch: Array<{ name: string; model: string }> = [];

  const code = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [plugin],
    tui: async (bridge: CliRuntimeBridge) => {
      capturedRunId = (await bridge.continueRun!('start team', { detached: true })) as string;
      const snap1 = await bridge.getRunSnapshot!(capturedRunId);
      assert.equal(snap1.state?.status, 'completed');
      capturedRunDir = snap1.runDir;
      const beforeMinions = (snap1.state?.minions as Array<{ name: string; model: string }>) ?? [];
      assert.equal(beforeMinions.find(m => m.name === 'helper')?.model, 'worker');
      assert.equal(beforeMinions.find(m => m.name === 'scout')?.model, 'legacyOnly');

      // Switch to beta: 'worker' matches beta's alias and stays 'worker'; unmatched 'fast'/'legacyOnly' fall back to beta's defaultModel ('lead').
      await bridge.switchModelProfile!('beta', { syncAllModels: true });
      await bridge.flushSession!(capturedRunId);

      const snap2 = await bridge.getRunSnapshot!(capturedRunId);
      syncedMinionsAfterSwitch = ((snap2.state?.minions as Array<{ name: string; model: string }>) ?? [])
        .map(m => ({ name: m.name, model: m.model }));

      const stateOnDisk = JSON.parse(await readFile(join(capturedRunDir, 'state.json'), 'utf8')) as {
        minions: Array<{ name: string; model: string }>;
      };
      persistedMinionsAfterSwitch = stateOnDisk.minions.map(m => ({ name: m.name, model: m.model }));
    },
  });

  assert.equal(code, 0);
  assert.ok(recordedModels.includes('worker'), 'helper initially used worker alias');
  assert.ok(recordedModels.includes('legacyOnly'), 'scout initially used legacyOnly alias');
  assert.equal(syncedMinionsAfterSwitch.find(m => m.name === 'orchestrator')?.model, 'lead');
  assert.equal(syncedMinionsAfterSwitch.find(m => m.name === 'helper')?.model, 'worker', 'matching alias is preserved on the new profile');
  assert.equal(syncedMinionsAfterSwitch.find(m => m.name === 'scout')?.model, 'lead', 'unmatched alias falls back to new profile defaultModel');
  assert.equal(persistedMinionsAfterSwitch.find(m => m.name === 'helper')?.model, 'worker');
  assert.equal(persistedMinionsAfterSwitch.find(m => m.name === 'scout')?.model, 'lead', 'persisted state.json reflects fallback defaultModel');
});

test('a warm session adopts new stall limits but retains plugin tools and listeners across reload', async t => {
  const { workspace, globalDir } = await createTempEnv(t);
  const previous = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (previous === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = previous;
  });
  await writeFile(join(globalDir, 'models', 'default.json'), JSON.stringify({
    defaultModel: 'fast', models: { fast: { model: 'mock', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' } },
  }));
  await writeFile(join(globalDir, 'limits.json'), JSON.stringify({ maxStalledSteps: 1 }));
  let generation = 0;
  const disposed: number[] = [];
  const invoked: number[] = [];
  const eventHooks = new Set<number>();
  const stateHooks = new Set<number>();
  const assertHooks = (id: number) => {
    assert.deepEqual([...eventHooks], [id]);
    assert.deepEqual([...stateHooks], [id]);
    eventHooks.clear();
    stateHooks.clear();
  };
  let calls = 0;
  const plugin: ClawPlugin = api => {
    const id = ++generation;
    api.onEvent(() => { eventHooks.add(id); });
    api.onState(() => { stateHooks.add(id); });
    api.addCapability({
      name: 'probe', description: 'Record plugin generation', parameters: { type: 'object', properties: {} },
      async execute() { invoked.push(id); return { id }; },
    });
    api.setModelAdapter(() => ({
      async complete(): Promise<ModelResponse> {
        calls++;
        const usage = { inputTokens: 2, outputTokens: 1, totalTokens: 3 };
        if (calls === 2) return { usage, message: { role: 'assistant', content: 'private' } };
        return { usage, message: { role: 'assistant', content: null, toolCalls: [
          { id: `probe-${calls}`, name: 'probe', arguments: '{}' },
          { id: `send-${calls}`, name: 'send', arguments: JSON.stringify({ to: 'user', content: 'ok' }) },
          { id: `sleep-${calls}`, name: 'sleep', arguments: '{}' },
        ] } };
      },
    }));
    return () => { disposed.push(id); };
  };
  await main(['--workspace', workspace], {
    isTTY: true, plugins: [plugin],
    tui: async bridge => {
      const runId = String(await bridge.continueRun('one', { detached: true }));
      assertHooks(1);
      await bridge.reloadResources!();
      assert.deepEqual(disposed, []);
      await bridge.updateLimitsConfig!({ maxStalledSteps: 2 });
      await bridge.continueRun('two', { runId, detached: true });
      assert.equal((await bridge.getRunSnapshot!(runId)).state?.status, 'completed');
      assertHooks(1);
      await bridge.continueRun('three', { detached: true });
      assertHooks(2);
      assert.deepEqual(invoked, [1, 1, 2]);
    },
  });
  assert.deepEqual(disposed, [1, 2]);
});
test('updating maxTurns to 0 and maxSteps hot-unblocks a historical run stopped by maxTurns', async t => {
  const { workspace, globalDir } = await createTempEnv(t);
  const prevHome = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevHome;
  });

  await writeFile(
    join(globalDir, 'models', 'default.json'),
    JSON.stringify({
      defaultModel: 'fast',
      models: {
        fast: { protocol: 'openai-chat', model: 'mock-fast', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'test' },
      },
    }),
    'utf8',
  );
  // Start with maxTurns = 1 and maxSteps = 1 so the run stops right after its first turn.
  await writeFile(
    join(globalDir, 'limits.json'),
    JSON.stringify({ limits: { maxTurns: 1, maxConcurrent: 2 }, maxSteps: 1 }),
    'utf8',
  );

  let callCount = 0;
  const mockAdapter: ModelAdapter = {
    async complete(req): Promise<ModelResponse> {
      callCount++;
      if (callCount === 1) {
        // A progress send does not settle the wake; the first turn hits both limits.
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: `tc-${callCount}`,
              name: 'send',
              arguments: JSON.stringify({ to: ['user'], content: 'Turn 1 output' }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      // Second turn: 2-step sequence (requires maxSteps updated from 1 -> 0 to succeed without hitting step limit).
      if (callCount === 2) {
        assert.deepEqual(req.capabilities.map(c => c.name), ['ls', 'send', 'sleep'], 'legacy run keeps its saved tools');
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'tc-ls',
              name: 'ls',
              arguments: JSON.stringify({ path: '.' }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{
            id: 'tc-final',
            name: 'send',
            arguments: JSON.stringify({ to: ['user'], content: 'Unblocked after maxTurns=0 & maxSteps=0' }),
          }, { id: 'tc-sleep', name: 'sleep', arguments: '{}' }],
        },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  const plugin: ClawPlugin = api => {
    api.setModelAdapter(() => mockAdapter);
  };

  let finalOutput = '';
  let finalStatus = '';
  const code = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [plugin],
    tui: async (bridge: CliRuntimeBridge) => {
      // Seed a historical run on disk that stopped due to Turn budget (turns = 100, status = stopped).
      const oldRunId = '2026-12-01T00-00-00-000Z-turncap';
      const oldRunDir = join(workspace, '.clawminions', 'runs', oldRunId);
      await mkdir(oldRunDir, { recursive: true });
      await writeFile(
        join(oldRunDir, 'state.json'),
        JSON.stringify({
          runId: oldRunId,
          rootId: 'minion-0',
          status: 'stopped',
          reason: 'Turn budget exhausted (100/100)',
          goal: 'old task',
          turns: 100,
          nextId: 1,
          nextMessage: 1,
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          minions: [{
            id: 'minion-0',
            name: 'orchestrator',
            model: 'legacy-deleted-alias',
            instructions: 'You are orchestrator.',
            status: 'idle',
            capabilities: [
              { name: 'send', delegable: true },
              { name: 'ls', delegable: true },
              { name: 'sleep', delegable: true },
            ],
            contacts: ['user'],
            history: [{ role: 'user', content: 'old task' }],
          }],
        }),
        'utf8',
      );
      await writeFile(join(oldRunDir, 'events.jsonl'), '', 'utf8');

      // Raise maxTurns to 0 (unlimited) and maxSteps to 0 (unlimited) via updateLimitsConfig.
      await bridge.updateLimitsConfig!({ limits: { maxTurns: 0 }, maxSteps: 0 }, { persist: true });

      // Hydrate & continue the historical run (also verifies legacy-deleted-alias migrates to 'fast').
      await bridge.continueRun!('please finish now', { runId: oldRunId, detached: true });
      const snap = await bridge.getRunSnapshot!(oldRunId);
      finalStatus = String(snap.state?.status ?? '');
      finalOutput = String(snap.state?.output ?? '');
    },
  });

  assert.equal(code, 0);
  assert.equal(finalStatus, 'completed');
  assert.equal(callCount, 3);
  assert.equal(finalOutput, 'Unblocked after maxTurns=0 & maxSteps=0');
});

test('exportRunArchive and importRunArchive round-trip with collision handling, security validation, and runs-index registration', async t => {
  const { root, workspace } = await createTempEnv(t);
  const runId = '2026-12-18T05-00-00-000Z-demo';
  const runDir = join(workspace, '.clawminions', 'runs', runId);
  await mkdir(runDir, { recursive: true });

  await writeFile(
    join(runDir, 'state.json'),
    JSON.stringify({
      runId,
      rootId: 'minion-0',
      status: 'completed',
      goal: 'Archive roundtrip test',
      output: 'Final exported answer',
      turns: 2,
      nextId: 1,
      nextMessage: 1,
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      minions: [{
        id: 'minion-0',
        name: 'orchestrator',
        model: 'fast',
        instructions: 'You are orchestrator.',
        status: 'idle',
        capabilities: [{ name: 'send', delegable: true }],
        contacts: ['user'],
        history: [],
      }],
    }),
    'utf8',
  );
  await writeFile(
    join(runDir, 'meta.json'),
    JSON.stringify({
      runId,
      goal: 'Archive roundtrip test',
      status: 'completed',
      createdAt: '2026-12-18T05:00:00.000Z',
      updatedAt: '2026-12-18T05:01:00.000Z',
      totalTokens: 150,
      minionCount: 1,
      lastPreview: 'Final exported answer',
    }),
    'utf8',
  );
  await writeFile(
    join(runDir, 'summary.json'),
    JSON.stringify({ runId, status: 'completed', totalTokens: 150 }),
    'utf8',
  );
  await writeFile(
    join(runDir, 'events.jsonl'),
    [
      JSON.stringify({ type: 'runtime.start', runId, timestamp: '2026-12-18T05:00:00.000Z', data: { goal: 'Archive roundtrip test' } }),
      JSON.stringify({ type: 'model.delta', runId, ephemeral: true, timestamp: '2026-12-18T05:00:01.000Z', data: { text: 'noise' } }),
      JSON.stringify({ type: 'runtime.complete', runId, timestamp: '2026-12-18T05:01:00.000Z', data: { output: 'Final exported answer' } }),
    ].join('\n') + '\n',
    'utf8',
  );

  // 1. Export archive (filters ephemeral events and never leaks credentials).
  const archive = await exportRunArchive({ workspace, runId, appVersion: '0.2.0-test' });
  assert.equal(archive.schema, 'clawminions.run-archive');
  assert.equal(archive.version, 1);
  assert.equal(archive.runId, runId);
  assert.equal(archive.events.length, 2, 'ephemeral events excluded from archive');
  assert.equal(archive.meta.totalTokens, 150);

  // 2. Import into the SAME workspace -> collision generates suffixed runId and rewrites state/meta/events + updates runs-index.json.
  const importedSame = await importRunArchive({ workspace, archive });
  assert.notEqual(importedSame.runId, runId, 'collision appends unique suffix');
  assert.ok(importedSame.runId.startsWith(`${runId}-import-`));
  const importedState = JSON.parse(await readFile(join(importedSame.directory, 'state.json'), 'utf8')) as { runId: string; output: string };
  assert.equal(importedState.runId, importedSame.runId);
  assert.equal(importedState.output, 'Final exported answer');
  const importedEvents = (await readFile(join(importedSame.directory, 'events.jsonl'), 'utf8'))
    .trim().split('\n').map(l => JSON.parse(l) as { runId: string });
  assert.equal(importedEvents.length, 2);
  assert.ok(importedEvents.every(ev => ev.runId === importedSame.runId));

  const recent = await listRecentRuns(workspace);
  assert.ok(recent.some(r => r.runId === importedSame.runId), 'imported run registered in runs-index.json');

  // 3. Import into a fresh workspace preserves original runId.
  const targetWorkspace = join(root, 'target-ws');
  await mkdir(targetWorkspace, { recursive: true });
  const importedFresh = await importRunArchive({ workspace: targetWorkspace, archive });
  assert.equal(importedFresh.runId, runId);
  const targetRecent = await listRecentRuns(targetWorkspace);
  assert.equal(targetRecent.length, 1);
  assert.equal(targetRecent[0]?.runId, runId);

  // Simultaneous imports of different histories must never share a target directory.
  const batch = await Promise.all(['a', 'b', 'c'].map(output => importRunArchive({
    workspace: targetWorkspace,
    archive: { ...archive, runId: 'batch', state: { ...archive.state, output } },
  })));
  assert.equal(new Set(batch.map(item => item.runId)).size, batch.length);
  assert.ok(batch.some(item => item.runId === 'batch'));
  const outputs = await Promise.all(batch.map(async item => JSON.parse(await readFile(join(item.directory, 'state.json'), 'utf8')).output));
  assert.deepEqual(outputs, ['a', 'b', 'c']);

  // 4. Reject path traversal and malformed archives.
  const traversalArchive: ClawRunArchiveV1 = { ...archive, runId: '../../etc/passwd' };
  await assert.rejects(
    () => importRunArchive({ workspace: targetWorkspace, archive: traversalArchive }),
    /Invalid runId/i,
  );
  await assert.rejects(
    () => importRunArchive({ workspace: targetWorkspace, archive: { schema: 'wrong', version: 1 } }),
    /Unsupported archive schema/i,
  );
  await assert.rejects(
    () => importRunArchive({ workspace: targetWorkspace, archive, maxBytes: 64 }),
    /exceeds maximum allowed size/i,
  );
});
