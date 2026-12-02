import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileTelemetry } from '../src/adapters/telemetry/index.js';
import { createOrgCapabilities } from '../src/capabilities/org/index.js';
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
  assert.equal(createOrgCapabilities().length, 8);
  assert.equal(createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' }).length, 11);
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
