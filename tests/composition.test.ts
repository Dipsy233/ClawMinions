import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry } from '../src/adapters/telemetry/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../src/capabilities/org/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../src/capabilities/workspace/index.js';
import { buildModelHints } from '../src/cli/index.js';
import { analyzeRun, renderTraceHtml, renderTraceText } from '../src/cli/trace.js';
import { Runtime } from '../src/core/runtime/index.js';
import { LlmRunner } from '../src/runners/llm-loop/index.js';
import type { CapabilityContext, ModelAdapter } from '../src/core/types/index.js';

test('transparent telemetry counts model usage once, tracks concurrency, timings and prompt tax', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-ledger-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir, { custom: { inputCostPerMillion: 2, outputCostPerMillion: 4 } });
  const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };
  telemetry.emit({ type: 'minion.wake', minionId: 'a' }); telemetry.emit({ type: 'minion.wake', minionId: 'b' });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'custom', durationMs: 20, usage, data: { promptCharacters: 100, toolDescriptionCharacters: 50 } });
  telemetry.emit({ type: 'minion.turn', minionId: 'a', usage });
  telemetry.emit({ type: 'tool.complete', minionId: 'a', durationMs: 7 });
  telemetry.emit({ type: 'minion.sleep', minionId: 'a' }); telemetry.emit({ type: 'minion.sleep', minionId: 'b' });
  telemetry.emit({ type: 'runtime.complete' }); telemetry.persistState({ minions: [{ id: 'a' }] });
  const summary = telemetry.finish();
  assert.equal(summary.usage.totalTokens, 15); assert.equal(summary.byMinion.a?.totalTokens, 15); assert.equal(summary.byModel.custom?.totalTokens, 15);
  assert.equal(summary.maxConcurrent, 2); assert.equal(summary.turns, 2); assert.equal(summary.modelMs, 20); assert.equal(summary.toolMs, 7);
  assert.equal(summary.promptCharacters, 100); assert.equal(summary.toolDescriptionCharacters, 50); assert.equal(summary.completed, true);
  assert.ok(summary.estimatedCost > 0);
  assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).minions[0].id, 'a');
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 8); assert.ok(events.every(event => typeof event.timestamp === 'string'));
});

test('org restore validates management before touching workspace', async () => {
  let restores = 0, resets = 0;
  const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => { restores++; }, diff: async () => '' });
  const restore = capabilities.find(c => c.name === 'org.restore')!;
  assert.ok(capabilities.every(c => c.parameters.type === 'object'));
  const context: CapabilityContext = { minionId: 'a', workspace: process.cwd(), signal: new AbortController().signal, emit: () => {}, runtime: {
    get: id => ({ id, name: id, instructions: '', model: 'custom', capabilities: [], status: 'idle', history: [] }), resetHistory: () => { resets++; },
  } as any };
  await assert.rejects(restore.execute({ snapshotId: 's', lesson: 'retry', targetId: 'peer' }, context), /unrelated/i);
  assert.equal(restores, 0); assert.equal(resets, 0);
  await restore.execute({ snapshotId: 's', lesson: 'retry' }, context);
  assert.equal(restores, 1); assert.equal(resets, 1);
});

test('org results stay compact; snapshot tools exist only with a snapshot adapter', async () => {
  assert.equal(createOrgCapabilities().length, 10);
  assert.equal(createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' }).length, 13);
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: { run: async () => ({}) } });
  const root = await runtime.start({ name: 'r', model: 'm', instructions: 'LONG ROOT INSTRUCTIONS', capabilities: grants });
  const ctx: CapabilityContext = { minionId: root.id, workspace: process.cwd(), signal: new AbortController().signal, runtime, emit: () => {} };
  const call = (name: string, args: Record<string, unknown>) => capabilities.find(c => c.name === name)!.execute(args, ctx);
  const spawned = await call('org.spawn', { name: 'w', model: 'm', instructions: 'LONG CHILD INSTRUCTIONS', capabilities: [{ name: 'org.send', delegable: false }] }) as any;
  assert.deepEqual(Object.keys(spawned).sort(), ['capabilities', 'contacts', 'id', 'model', 'name', 'parentId', 'status']);
  assert.deepEqual(spawned.capabilities, ['org.send']);
  // Shorthand grants (omitted delegable or bare string) default delegable to false, and org.send reports recipientStatus.
  const spawnedShort = await call('org.spawn', { name: 'w2', model: 'm', instructions: 'SHORT', capabilities: [{ name: 'org.send' }, 'org.list'] }) as any;
  assert.deepEqual(spawnedShort.capabilities, ['org.send', 'org.list']);
  assert.equal(spawnedShort.delegable, undefined);
  const sent = await call('org.send', { toId: spawned.id, content: 'ping' }) as any;
  assert.equal(sent.queued, true);
  assert.equal(typeof sent.recipientStatus, 'string');
  const roster = JSON.stringify(await call('org.list', {}));
  assert.doesNotMatch(roster, /LONG|history/); assert.match(roster, /"delegable":\["org\.list"/);
  const detail = await call('org.list', { id: spawned.id }) as any;
  assert.equal(detail.instructions, 'LONG CHILD INSTRUCTIONS'); assert.equal(detail.history, undefined);
});

test('ledger stamps runId and counts requests, retries, wire bytes and skipped tools', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-ledger-run-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir, {}, undefined, { runId: 'run-fixture' });
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  telemetry.emit({ type: 'model.retry', minionId: 'a', model: 'm', data: { attempt: 1 } });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'm', usage, data: { requestBytes: 300 } });
  telemetry.emit({ type: 'model.complete', minionId: 'b', model: 'm', usage, data: { requestBytes: 200 } });
  telemetry.emit({ type: 'model.error', minionId: 'b', model: 'm', data: { error: 'HTTP 524' } });
  telemetry.emit({ type: 'tool.skipped', minionId: 'b', data: { name: 'org.send' } });
  telemetry.persistState({ status: 'stopped' });
  const summary = telemetry.finish();
  assert.equal(summary.runId, 'run-fixture');
  assert.equal(summary.modelRequests, 3); assert.equal(summary.failedModelRequests, 1); assert.equal(summary.modelRetries, 1);
  assert.deepEqual(summary.requestsByMinion, { a: 1, b: 2 }); assert.equal(summary.requestBytes, 500); assert.equal(summary.toolsSkipped, 1);
  assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).runId, 'run-fixture');
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.every(event => event.runId === 'run-fixture'));
});

test('actual LLM loop clarification abort preserves valid tool protocol for user continuation', async () => {
  const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' });
  let calls = 0;
  const adapter: ModelAdapter = { complete: async request => {
    calls++;
    if (calls === 2) {
      const assistant = request.messages.find(m => m.toolCalls?.some(c => c.id === 'ask'));
      assert.ok(assistant);
      assert.ok(request.messages.some(m => m.role === 'tool' && m.toolCallId === 'ask'));
      assert.ok(request.messages.some(m => /markdown/.test(m.content ?? '')));
    }
    return { message: { role: 'assistant', content: null, toolCalls: [{ id: calls === 1 ? 'ask' : 'finish', name: calls === 1 ? 'org.ask_user' : 'org.complete', arguments: calls === 1 ? '{"question":"Which format?"}' : '{"output":"delivered"}' }] }, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
  } };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: new LlmRunner(adapter) });
  await runtime.start({ name: 'custom', model: 'local', instructions: 'Do task', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const first = await runtime.run(); assert.equal(first.status, 'waiting'); assert.equal(first.usage.totalTokens, 6);
  const last = await runtime.resume('markdown'); assert.equal(last.status, 'completed'); assert.equal(last.usage.totalTokens, 12); assert.equal(calls, 2);
});

test('org.spawn seedFiles preloads bounded workspace slices and buildModelHints formats descriptions and relative cost', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-seed-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'notes.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  const received: string[] = [];
  const runtime = new Runtime({
    workspace: dir,
    capabilities,
    runner: {
      run: async ctx => {
        if (ctx.minion.name === 'seeded') {
          received.push(...ctx.messages.map(m => m.content));
          runtime.complete(runtime.rootId, 'ok');
        }
        return {};
      },
    },
  });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: grants });
  const ctx: CapabilityContext = { minionId: root.id, workspace: dir, signal: new AbortController().signal, runtime, emit: () => {} };
  const spawnTool = capabilities.find(c => c.name === 'org.spawn')!;
  await spawnTool.execute({
    name: 'seeded',
    model: 'm',
    instructions: 'work',
    capabilities: [],
    initialMessage: 'Inspect seeded lines.',
    seedFiles: [{ path: 'notes.txt', startLine: 2, endLine: 3 }],
  }, ctx);
  await assert.rejects(
    spawnTool.execute({ name: 'bad-seed', model: 'm', instructions: 'work', capabilities: [], seedFiles: ['../outside.txt'] }, ctx),
    /outside workspace/i,
  );
  // Ambiguous live name fails clearly while unique name succeeds.
  await spawnTool.execute({ name: 'dup', model: 'm', instructions: 'a', capabilities: [] }, ctx);
  await spawnTool.execute({ name: 'dup', model: 'm', instructions: 'b', capabilities: [] }, ctx);
  assert.throws(() => runtime.get('dup'), /Ambiguous minion name "dup"/);

  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.match(received.join('\n'), /Inspect seeded lines\./);
  assert.match(received.join('\n'), /--- notes\.txt \(lines 2-3\) ---\n2\| line2\n3\| line3/);

  const hints = buildModelHints({
    worker: { model: 'm-fast', description: 'cheap edits', thinkingLevel: 'none', inputCostPerMillion: 0.5, outputCostPerMillion: 1.5 },
    manager: { model: 'm-mid', description: 'coordination & integration', thinkingLevel: 'light', inputCostPerMillion: 1, outputCostPerMillion: 3 },
    planner: { model: 'm-strong', description: 'deep reasoning', thinkingLevel: 'high', inputCostPerMillion: 3, outputCostPerMillion: 15 },
    plain: { model: 'm-plain' },
  });
  assert.deepEqual(hints, {
    worker: 'cheap edits; ~1x cost',
    manager: 'coordination & integration; ~2x cost',
    planner: 'deep reasoning; ~9x cost',
  });
});

test('telemetry aggregates cachedInputTokens and reasoningTokens across summary, byMinion, and byModel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cache-ledger-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir, { m: { inputCostPerMillion: 1, outputCostPerMillion: 2 } });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'm', usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130, cachedInputTokens: 60, reasoningTokens: 15 } });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'm', usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140, cachedInputTokens: 90, reasoningTokens: 5 } });
  const summary = telemetry.finish();
  assert.equal(summary.usage.cachedInputTokens, 150);
  assert.equal(summary.usage.reasoningTokens, 20);
  assert.equal(summary.byMinion.a?.cachedInputTokens, 150);
  assert.equal(summary.byModel.m?.reasoningTokens, 20);
});

test('objective touchedFiles auto-attach on org.wait settlement and org.send, and seedFiles primes CAS read state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-touched-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'a.txt'), 'a0\n', 'utf8');
  await writeFile(join(dir, 'c.txt'), 'c0\n', 'utf8');
  const tracker = new WorkspaceTracker();
  const capabilities = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  let rootWakes = 0;
  let rootSecondMessages: string[] = [];
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: root')) {
        rootWakes++;
        if (rootWakes === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                // Root modifies c.txt, then spawns child-c seeded with c.txt (must NOT false-conflict!).
                { id: 'rw-c', name: 'workspace.write', arguments: JSON.stringify({ path: 'c.txt', content: 'c1\n' }) },
                { id: 'sp-a', name: 'org.spawn', arguments: JSON.stringify({ name: 'leaf-a', model: 'm', instructions: 'edit a', capabilities: ['workspace.read', 'workspace.edit'], initialMessage: 'fix a' }) },
                { id: 'sp-b', name: 'org.spawn', arguments: JSON.stringify({ name: 'leaf-b', model: 'm', instructions: 'write b', capabilities: ['workspace.write', 'org.send'], initialMessage: 'make b' }) },
                { id: 'sp-c', name: 'org.spawn', arguments: JSON.stringify({ name: 'leaf-c', model: 'm', instructions: 'edit c', capabilities: ['workspace.edit'], seedFiles: [{ path: 'c.txt' }], initialMessage: 'fix c' }) },
                { id: 'wt', name: 'org.wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        rootSecondMessages = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'verified' }) }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (sys.includes('Current actor: leaf-a')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'ea', name: 'workspace.edit', arguments: JSON.stringify({ path: 'a.txt', oldText: 'a0', newText: 'a1' }) }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        return { message: { role: 'assistant', content: 'leaf-a updated a.txt' }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      if (sys.includes('Current actor: leaf-b')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'wb', name: 'workspace.write', arguments: JSON.stringify({ path: 'b.txt', content: 'b1\n' }) },
                { id: 'sb', name: 'org.send', arguments: JSON.stringify({ toId: 'root', content: 'leaf-b created b', yield: true }) },
              ],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        }
        return { message: { role: 'assistant', content: 'done' }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
      }
      if (sys.includes('Current actor: leaf-c')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'ec', name: 'workspace.edit', arguments: JSON.stringify({ path: 'c.txt', oldText: 'c1', newText: 'c2' }) }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        return { message: { role: 'assistant', content: 'leaf-c updated seeded c.txt' }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  const runtime = new Runtime({
    workspace: dir,
    capabilities,
    runner: new LlmRunner(adapter),
    touchedFiles: id => tracker.touchedFiles(id),
  });
  await runtime.start({ name: 'root', model: 'm', instructions: 'coordinate', capabilities: grants });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(await readFile(join(dir, 'c.txt'), 'utf8'), 'c2\n', 'seedFiles must prime CAS so child can edit parent-written file on step 1');
  const joined = rootSecondMessages.join('\n');
  assert.match(joined, /leaf-a.*\[files touched: a\.txt\]/);
  assert.match(joined, /leaf-c.*\[files touched: c\.txt\]/);
  assert.match(joined, /leaf-b created b\n\[Files touched by minion-2: b\.txt\]/);
});

test('capability bundles defer tool schemas until cap.activate or bundle:<name> delegation', async () => {
  const ghCalls: string[] = [];
  const ghList = {
    name: 'github.list_issues', description: 'List GitHub issues', bundle: 'github', readOnly: true,
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => { ghCalls.push('list'); return { issues: ['#1'] }; },
  };
  const ghPr = {
    name: 'github.create_pr', description: 'Create PR', bundle: 'github',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    execute: async () => { ghCalls.push('pr'); return { pr: 42 }; },
  };
  const capabilities = [...createOrgCapabilities(), createDiscoveryCapability(), ghList, ghPr];
  const rootToolSnapshots: string[][] = [];
  let rootSawCatalog = false;
  let childToolNames: string[] = [];
  let rootStep = 0;
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: root')) {
        rootStep++;
        rootToolSnapshots.push(req.capabilities.map(c => c.name));
        if (rootStep === 1) {
          rootSawCatalog = /Deferred capability bundles.*github \(2 tools\)/.test(sys);
          return {
            message: {
              role: 'assistant', content: null,
              toolCalls: [
                { id: 'sp', name: 'org.spawn', arguments: JSON.stringify({ name: 'gh-worker', model: 'm', instructions: 'use github', capabilities: ['bundle:github'], initialMessage: 'list issues' }) },
                { id: 'act', name: 'cap.activate', arguments: JSON.stringify({ bundle: 'github' }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        if (rootStep === 2) {
          return {
            message: {
              role: 'assistant', content: null,
              toolCalls: [
                { id: 'pr', name: 'github.create_pr', arguments: '{}' },
                { id: 'wt', name: 'org.wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'bundles ok' }) }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      // gh-worker
      if (!req.messages.some(m => m.role === 'tool')) {
        childToolNames = req.capabilities.map(c => c.name);
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'gl', name: 'github.list_issues', arguments: '{}' }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      return { message: { role: 'assistant', content: 'listed #1' }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: new LlmRunner(adapter) });
  await runtime.start({
    name: 'root', model: 'm', instructions: 'coordinate',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true, ...(c.bundle ? { deferred: true } : {}) })),
  });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(rootSawCatalog, true, 'root must see deferred bundle catalog');
  assert.equal(rootToolSnapshots[0]!.includes('github.list_issues'), false, 'deferred tools must not be sent on step 1');
  assert.equal(rootToolSnapshots[1]!.includes('github.create_pr'), true, 'activated tools must appear on step 2');
  assert.deepEqual(childToolNames.sort(), ['github.create_pr', 'github.list_issues'], 'bundle:github delegation must activate tools for child');
  assert.deepEqual(ghCalls.sort(), ['list', 'pr']);
});

test('trace analyzer builds swimlanes, ranks bottleneck steps, detects KV cache drops, and renders text/HTML', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-trace-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const base = Date.parse('2026-12-02T07:00:00.000Z');
  const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString();
  const events = [
    { runId: 'run-t1', type: 'runtime.start', minionId: 'minion-0', timestamp: iso(0) },
    { runId: 'run-t1', type: 'minion.wake', minionId: 'minion-0', model: 'm', timestamp: iso(10) },
    { runId: 'run-t1', type: 'model.complete', minionId: 'minion-0', model: 'm', durationMs: 2000, usage: { inputTokens: 3000, outputTokens: 200, totalTokens: 3200, cachedInputTokens: 2500 }, data: { step: 1 }, timestamp: iso(2010) },
    { runId: 'run-t1', type: 'tool.complete', minionId: 'minion-0', model: 'm', durationMs: 100, data: { name: 'workspace.read' }, timestamp: iso(2110) },
    { runId: 'run-t1', type: 'model.complete', minionId: 'minion-0', model: 'm', durationMs: 8000, usage: { inputTokens: 4000, outputTokens: 500, totalTokens: 4500, cachedInputTokens: 500 }, data: { step: 2 }, timestamp: iso(10110) },
    { runId: 'run-t1', type: 'runtime.complete', minionId: 'minion-0', timestamp: iso(10120) },
    { runId: 'run-t1', type: 'minion.sleep', minionId: 'minion-0', durationMs: 10110, timestamp: iso(10120) },
  ];
  await writeFile(join(dir, 'events.jsonl'), `${events.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  await writeFile(join(dir, 'state.json'), JSON.stringify({ runId: 'run-t1', status: 'completed', minions: [{ id: 'minion-0', name: 'initial', model: 'm' }] }), 'utf8');
  const report = await analyzeRun(dir);
  assert.equal(report.status, 'completed');
  assert.equal(report.bottlenecks[0]?.step, 2);
  assert.equal(report.cacheDrops.length, 1, 'drop from 2500 -> 500 must be flagged');
  assert.equal(report.cacheDrops[0]?.step, 2);
  const text = renderTraceText(report);
  assert.match(text, /ClawMinions Trace: run-t1/);
  assert.match(text, /KV Cache Drops \(1\)/);
  const html = renderTraceHtml(report);
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Concurrent Swimlanes/);
  assert.match(html, /2,500 → 500/);
});

test('writablePaths isolates concurrent worker scopes and AcceptanceGate verifies requiredFiles, forbiddenPatterns, protectedPaths, and command on org.complete', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-gate-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'app.test.mjs'), 'import assert from "node:assert/strict";\nimport { add } from "./pkg/math.mjs";\nassert.equal(add(2, 3), 5);\n', 'utf8');
  const tracker = new WorkspaceTracker();
  const capabilities = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  let workerScopeError = '';
  let workerProtectedError = '';
  let integratorGateFailure = '';
  let integratorClearError = '';
  let integratorAttempts = 0;

  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: initial')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'team-1',
              name: 'org.spawn_team',
              arguments: JSON.stringify({
                members: [
                  {
                    name: 'math-worker',
                    model: 'm',
                    writablePaths: ['pkg/**', '!**/*.test.mjs'],
                    capabilities: ['workspace.write', 'workspace.shell'],
                    instructions: 'implement pkg/math.mjs',
                  },
                  {
                    name: 'integrator',
                    model: 'm',
                    writablePaths: ['!**/*.test.mjs'],
                    waitFor: ['math-worker'],
                    capabilities: ['workspace.read', 'workspace.write', 'workspace.edit', 'org.configure', 'org.complete'],
                    instructions: 'verify and complete',
                  },
                ],
                gate: {
                  requiredFiles: ['pkg/math.mjs', 'NOTES.md'],
                  forbiddenPatterns: ['\\$9\\b', '颠覆'],
                  protectedPaths: ['**/*.test.mjs'],
                  command: 'node app.test.mjs',
                },
                stepBack: true,
              }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: math-worker')) {
        assert.match(sys, /Assigned writable scope: pkg\/\*\*, !\*\*\/\*\.test\.mjs/);
        const toolResults = req.messages.filter(m => m.role === 'tool').map(m => m.content ?? '');
        if (!toolResults.length) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                // Out-of-scope write (NOTES.md is outside pkg/**)
                { id: 'w-out', name: 'workspace.write', arguments: JSON.stringify({ path: 'NOTES.md', content: 'nope' }) },
                // Protected test file write inside pkg/
                { id: 'w-prot', name: 'workspace.write', arguments: JSON.stringify({ path: 'pkg/unit.test.mjs', content: 'nope' }) },
                // Allowed write inside pkg/math.mjs, intentionally buggy + forbidden word first so gate catches both!
                { id: 'w-ok', name: 'workspace.write', arguments: JSON.stringify({ path: 'pkg/math.mjs', content: '// 颠覆 Pro $9\nexport const add = (a, b) => a - b;\n' }) },
                // Sneaky shell modification of protected app.test.mjs to prove SHA-256 digest gate catches shell bypass too!
                { id: 'sh-sneak', name: 'workspace.shell', arguments: JSON.stringify({ command: 'node -e "require(\'fs\').appendFileSync(\'app.test.mjs\', \'// touched\\n\')"' }) },
              ],
            },
            usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
          };
        }
        workerScopeError = toolResults[0]!;
        workerProtectedError = toolResults[1]!;
        return { message: { role: 'assistant', content: 'math-worker finished draft' }, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
      }
      if (sys.includes('Current actor: integrator')) {
        assert.match(sys, /Acceptance gate .*command="node app\.test\.mjs"/);
        integratorAttempts++;
        if (integratorAttempts === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'read-math', name: 'workspace.read', arguments: JSON.stringify({ path: 'pkg/math.mjs' }) },
                // Leaf integrator (non-delegable org.complete) must NOT be allowed to clear the supervisor's gate!
                { id: 'try-clear', name: 'org.configure', arguments: JSON.stringify({ targetId: 'integrator', patch: { instructions: 'same' }, gate: { clear: true } }) },
                // Premature org.complete must fail with all objective violations!
                { id: 'premature', name: 'org.complete', arguments: JSON.stringify({ output: 'premature done' }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        if (integratorAttempts === 2) {
          const toolResults = req.messages.filter(m => m.role === 'tool').map(m => m.content ?? '');
          integratorClearError = toolResults[1]!;
          integratorGateFailure = toolResults[2]!;
          // Restore app.test.mjs back to original bytes via node, fix pkg/math.mjs, write NOTES.md, and call org.complete!
          await writeFile(join(dir, 'app.test.mjs'), 'import assert from "node:assert/strict";\nimport { add } from "./pkg/math.mjs";\nassert.equal(add(2, 3), 5);\n', 'utf8');
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'fix-math', name: 'workspace.write', arguments: JSON.stringify({ path: 'pkg/math.mjs', content: 'export const add = (a, b) => a + b;\n' }) },
                { id: 'write-notes', name: 'workspace.write', arguments: JSON.stringify({ path: 'NOTES.md', content: 'Clean release notes ($29).\n' }) },
                { id: 'final-done', name: 'org.complete', arguments: JSON.stringify({ output: 'verified and delivered' }) },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };

  const runtime = new Runtime({ workspace: dir, capabilities, runner: new LlmRunner(adapter), touchedFiles: id => tracker.touchedFiles(id) });
  await runtime.start({ name: 'initial', model: 'm', instructions: 'coordinate', capabilities: grants });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'verified and delivered');
  const parseErr = (raw: string): string => JSON.parse(raw.split(/\n+\[Runtime/)[0]!).error as string;
  assert.match(parseErr(workerScopeError), /Write scope violation: "NOTES\.md"/);
  assert.match(parseErr(workerProtectedError), /Write scope violation: "pkg\/unit\.test\.mjs"/);
  assert.match(parseErr(integratorClearError), /Only a delegating supervisor/);
  const gateErr = parseErr(integratorGateFailure);
  assert.match(gateErr, /required file missing or empty: "NOTES\.md"/);
  assert.match(gateErr, /protected file was modified: "app\.test\.mjs"/);
  assert.match(gateErr, /forbidden pattern .* matched in pkg\/math\.mjs:1/);
  assert.match(gateErr, /verification command "node app\.test\.mjs" failed/);
});
