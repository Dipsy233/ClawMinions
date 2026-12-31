import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import * as rootBarrel from '../../src/index.js';
import { FileTelemetry } from '../../src/adapters/telemetry/index.js';
import { createSnapshotAdapter } from '../../src/adapters/snapshot/index.js';
import { connectMcpCapabilities } from '../../src/capabilities/mcp/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';
import { loadConfig } from '../../src/config/schema.js';
import { analyzeRun, buildModelHints, DEFAULT_PRIME_PROMPT, renderTraceHtml, renderTraceText } from '../../src/backend/index.js';
import { loadPrimeInstructions } from '../../src/backend/orchestrator-instructions.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import { LlmRunner as ProductionRunner } from '../../src/runners/llm-loop/index.js';
import type { CapabilityContext, ModelAdapter, ModelRequest } from '../../src/core/types/index.js';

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
  const summary = await telemetry.finish();
  assert.equal(summary.usage.totalTokens, 15); assert.equal(summary.byMinion.a?.totalTokens, 15); assert.equal(summary.byModel.custom?.totalTokens, 15);
  assert.equal(summary.maxConcurrent, 2); assert.equal(summary.turns, 2); assert.equal(summary.modelMs, 20); assert.equal(summary.toolMs, 7);
  assert.equal(summary.promptCharacters, 100); assert.equal(summary.toolDescriptionCharacters, 50); assert.equal(summary.completed, true);
  assert.equal(summary.pricingConfigured, true);
  assert.ok(summary.estimatedCost !== null && summary.estimatedCost > 0);
  assert.equal(summary.savedCacheCost, null, 'savedCacheCost stays null when cachedInputCostPerMillion is unset');
  assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).minions[0].id, 'a');
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 8); assert.ok(events.every(event => typeof event.timestamp === 'string'));
});

test('org restore validates management before touching workspace', async () => {
  let restores = 0, resets = 0;
  const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => { restores++; }, diff: async () => '' });
  const restore = capabilities.find(c => c.name === 'restore')!;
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
  assert.equal(createOrgCapabilities().length, 7);
  assert.deepEqual(createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' }).map(c => c.name),
    ['members', 'hire', 'configure', 'retire', 'send', 'sleep', 'wait', 'snapshot', 'diff', 'restore']);
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: { async run(ctx) {
    if (ctx.minion.name === 'r') await ctx.invoke('send', { to: 'user', content: 'ok' });
    await ctx.invoke('sleep', {});
    return { sleepRequested: true };
  } } });
  const root = await runtime.start({ name: 'r', model: 'm', instructions: 'LONG ROOT INSTRUCTIONS', capabilities: grants });
  const ctx: CapabilityContext = { minionId: root.id, workspace: process.cwd(), signal: new AbortController().signal, runtime, emit: () => {} };
  const call = (name: string, args: Record<string, unknown>) => capabilities.find(c => c.name === name)!.execute(args, ctx);
  const single = await call('hire', { members: [{ name: 'w', model: 'm', instructions: 'LONG CHILD INSTRUCTIONS', capabilities: [{ name: 'send', delegable: false }, 'sleep'] }] }) as any;
  assert.equal(single.peersLinked, false);
  assert.equal(single.members.length, 1);
  const [spawned] = single.members;
  assert.deepEqual(Object.keys(spawned).sort(), ['capabilities', 'contacts', 'id', 'manager', 'model', 'name', 'status']);
  assert.equal(spawned.manager, 'r');
  assert.deepEqual(spawned.contacts, ['r']);
  assert.deepEqual(spawned.capabilities, ['send', 'sleep']);
  // Shorthand grants (omitted delegable or bare string) default delegable to false, and send reports recipientStatus.
  const { members: [spawnedShort] } = await call('hire', { members: [{ name: 'w2', model: 'm', instructions: 'SHORT', capabilities: [{ name: 'send' }, 'members', 'sleep'] }] }) as any;
  assert.deepEqual(spawnedShort.capabilities, ['send', 'members', 'sleep']);
  assert.equal(spawnedShort.delegable, undefined);
  const sent = await call('send', { to: spawned.id, content: 'ping' }) as any;
  assert.equal(sent.queued, true);
  assert.equal(typeof sent.recipientStatus, 'string');
  const roster = JSON.stringify(await call('members', {}));
  assert.doesNotMatch(roster, /LONG|history/); assert.match(roster, /"delegable":\["members"/);
  const detail = await call('members', { member: spawned.id }) as any;
  await assert.rejects(call('configure', { targetId: spawned.id, patch: { name: 'bad' } }), /member/);
  await assert.rejects(call('retire', { targetId: spawned.id }), /member/);
  assert.equal(detail.instructions, 'LONG CHILD INSTRUCTIONS'); assert.equal(detail.history, undefined);

  assert.equal((await runtime.run()).status, 'completed');
  const metadata = runtime.get('w', { includeHistory: false });
  assert.deepEqual(metadata.history, []);
  assert.ok(runtime.list({ includeHistory: false }).every(m => m.history.length === 0));
  metadata.capabilities.length = 0;
  const full = runtime.get('w');
  assert.ok(full.history.length > 0);
  assert.deepEqual(full.capabilities.map(c => c.name), ['send', 'sleep']);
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
  const summary = await telemetry.finish();
  assert.equal(summary.runId, 'run-fixture');
  assert.equal(summary.pricingConfigured, false);
  assert.equal(summary.estimatedCost, null, 'unpriced models report null estimatedCost instead of 0');
  assert.equal(summary.savedCacheCost, null);
  assert.equal(summary.modelRequests, 3); assert.equal(summary.failedModelRequests, 1); assert.equal(summary.modelRetries, 1);
  assert.deepEqual(summary.requestsByMinion, { a: 1, b: 2 }); assert.equal(summary.requestBytes, 500); assert.equal(summary.toolsSkipped, 1);
  assert.equal(JSON.parse(await readFile(join(dir, 'state.json'), 'utf8')).runId, 'run-fixture');
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.every(event => event.runId === 'run-fixture'));
});

test('LLM loop preserves send and sleep tool results across user continuation', async () => {
  const capabilities = createOrgCapabilities({ capture: async () => 's', restore: async () => {}, diff: async () => '' });
  let calls = 0;
  const adapter: ModelAdapter = { complete: async request => {
    calls++;
    if (calls === 2) {
      const assistant = request.messages.find(m => m.toolCalls?.some(c => c.id === 'ask'));
      assert.ok(assistant);
      assert.ok(request.messages.some(m => m.role === 'tool' && m.toolCallId === 'ask'));
      assert.ok(request.messages.some(m => m.role === 'tool' && m.toolCallId === 'sleep'));
      assert.ok(request.messages.some(m => /markdown/.test(m.content ?? '')));
    }
    return { message: { role: 'assistant', content: null, toolCalls: [{ id: calls === 1 ? 'ask' : 'finish', name: 'send', arguments: calls === 1 ? '{"to":"user","content":"Which format?"}' : '{"to":"user","content":"delivered"}' }, { id: 'sleep', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
  } };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: fixtureRunner(adapter) });
  await runtime.start({ name: 'custom', model: 'local', instructions: 'Do task', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const first = await runtime.run(); assert.equal(first.status, 'completed'); assert.equal(first.output, 'Which format?'); assert.equal(first.usage.totalTokens, 6);
  const last = await runtime.continueRun('markdown'); assert.equal(last.status, 'completed'); assert.equal(last.output, 'delivered'); assert.equal(last.usage.totalTokens, 6); assert.equal(calls, 2);
});

test('hire seedFiles preloads bounded workspace slices and buildModelHints formats descriptions and relative cost', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-seed-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'notes.txt'), 'line1\nline2\nline3\nline4\n', 'utf8');
  const capabilities = [...createOrgCapabilities(), createWorkspaceCapabilities().find(c => c.name === 'read')!];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  const received: string[] = [];
  const runtime = new Runtime({
    workspace: dir,
    capabilities,
    runner: {
      run: async ctx => {
        if (ctx.minion.name === 'seeded') {
          received.push(...ctx.messages.map(m => m.content));
          await ctx.invoke('send', { to: 'user', content: 'ok' });
        }
        await ctx.invoke('sleep', {});
        return { sleepRequested: true };
      },
    },
  });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: grants });
  const ctx: CapabilityContext = { minionId: root.id, workspace: dir, signal: new AbortController().signal, runtime, emit: () => {} };
  const hireTool = capabilities.find(c => c.name === 'hire')!;
  await hireTool.execute({ members: [{
    name: 'seeded',
    model: 'm',
    instructions: 'work',
    capabilities: ['send', 'sleep'],
    contacts: ['user'],
    initialMessage: 'Inspect seeded lines.',
    seedFiles: [{ path: 'notes.txt', startLine: 2, endLine: 3 }],
  }] }, ctx);
  await assert.rejects(
    hireTool.execute({ members: [{ name: 'bad-seed', model: 'm', instructions: 'work', capabilities: [], seedFiles: ['../outside.txt'] }] }, ctx),
    /outside workspace/i,
  );
  // Live member names must be unique (retired names are released and reusable).
  const hireDup = (instructions: string) => hireTool.execute({ members: [{ name: 'dup', model: 'm', instructions }] }, ctx);
  await hireDup('a');
  await assert.rejects(hireDup('b'), /already in use by a live member/);
  await runtime.retire(root.id, 'dup');
  await hireDup('b');
  assert.equal(runtime.get('dup').instructions, 'b');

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

test('hire requires caller read only for actual seedFiles preloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-seed-permission-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const capabilities = [...createWorkspaceCapabilities(), ...createOrgCapabilities()];
  const runtime = new Runtime({ workspace: dir, capabilities, runner: { async run(ctx) {
    const member = { name: 'idle', model: 'm', instructions: 'work' };
    const seedFiles = ['missing.txt']; // Permission is checked before even probing for existence.
    await assert.rejects(ctx.invoke('hire', { members: [member], seedFiles }), /Capability not held: read/);
    await assert.rejects(ctx.invoke('hire', { members: [{ ...member, seedFiles }] }), /Capability not held: read/);
    await ctx.invoke('hire', { members: [{ ...member, start: 'standby' }], seedFiles });
    await ctx.invoke('send', { to: 'user', content: 'checked' });
    await ctx.invoke('sleep', {});
    return {};
  } } });
  await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: ['hire', 'send', 'sleep'].map(name => ({ name, delegable: false })) });
  assert.equal((await runtime.run()).output, 'checked');
  assert.equal(runtime.get('idle').initialMessage, undefined);
});

test('hire rejects images, binary and invalid UTF-8 anywhere in a seeded file, with or without CAS', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-seed-types-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'image.gif'), Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'));
  await writeFile(join(dir, 'binary.txt'), 'text\0data');
  await writeFile(join(dir, 'invalid.txt'), Buffer.concat([Buffer.from('line\n' + 'x'.repeat(65536)), Buffer.from([0xe4, 0xb8])]));
  await writeFile(join(dir, 'valid.txt'), 'a'.repeat(65534) + '\n虾\t兵\r\n'); // Character split across byte chunks.
  for (const tracker of [undefined, new WorkspaceTracker()]) {
    const capabilities = [...createWorkspaceCapabilities({ tracker }), ...createOrgCapabilities(undefined, { tracker })];
    const runtime = new Runtime({ workspace: dir, capabilities, runner: { async run(ctx) {
      if (ctx.minion.name === 'root') {
        const member = { name: 'child', model: 'm', instructions: 'work' };
        for (const path of ['image.gif', 'binary.txt', 'invalid.txt']) {
          await assert.rejects(ctx.invoke('hire', { members: [member], seedFiles: [{ path, endLine: 1 }] }), /UTF-8 text/);
        }
        await ctx.invoke('hire', { members: [{ ...member, seedFiles: [{ path: 'valid.txt', startLine: 2 }] }] });
        await ctx.invoke('send', { to: 'user', content: 'checked' });
      }
      await ctx.invoke('sleep', {});
      return {};
    } } });
    await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: ['hire', 'send', 'sleep', 'read'].map(name => ({ name, delegable: false })) });
    assert.equal((await runtime.run()).output, 'checked');
    const child = runtime.get('child');
    assert.match(child.initialMessage!, /2\| 虾\t兵\n/);
    assert.equal(child.capabilities.some(c => c.name === 'read'), false);
  }
});

test('shared seeds are bounded, deduplicated and tracked at read time before any peer can wake', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-team-seed-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'shared.txt'), 'old\n');
  await writeFile(join(dir, 'private.txt'), 'extra\n');
  await writeFile(join(dir, 'large.txt'), 'x'.repeat(9000));
  const tracker = new WorkspaceTracker();
  const capabilities = [...createWorkspaceCapabilities({ tracker }), ...createOrgCapabilities(undefined, { tracker })];
  const runtime = new Runtime({ workspace: dir, capabilities, runner: { run: async () => ({}) }, telemetry: { emit(e) {
    if (e.type === 'minion.spawn' && e.data?.parentId) writeFileSync(join(dir, 'shared.txt'), 'new\n');
  } } });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  const call = (name: string, args: Record<string, unknown>, minionId = root.id) => capabilities.find(c => c.name === name)!.execute(args, {
    runtime, minionId, workspace: dir, signal: new AbortController().signal, emit: () => {},
  });
  const member = { model: 'm', instructions: 'work' };
  const team = { sharedCapabilities: ['read', 'write'], members: [
    { ...member, name: 'a', initialMessage: 'start', seedFiles: [{ path: 'shared.txt' }, 'private.txt'] },
    { ...member, name: 'b', waitFor: ['a'] },
    { ...member, name: 'c', start: 'standby' },
  ] };
  await assert.rejects(call('hire', { ...team, seedFiles: ['missing.txt'] }), /Not found/);
  assert.equal(runtime.list().length, 1);
  await call('hire', { ...team, seedFiles: ['shared.txt', 'large.txt'] });
  const [a, b, c] = ['a', 'b', 'c'].map(name => runtime.get(name));
  assert.match(a.initialMessage!, /^start[\s\S]*1\| old[\s\S]*1\| extra/);
  assert.equal(a.initialMessage!.split('--- shared.txt').length, 2);
  assert.ok(a.initialMessage!.length < 5000);
  assert.match(b.initialMessage!, /1\| old/);
  assert.doesNotMatch(b.initialMessage!, /extra/);
  assert.equal(c.initialMessage, undefined);
  assert.equal(c.status, 'idle');
  for (const peer of [a, b]) {
    await assert.rejects(call('write', { path: 'shared.txt', content: 'stale' }, peer.id), /Conflict/);
    const fresh = await call('read', { path: 'shared.txt' }, peer.id) as any;
    assert.match(fresh.content, /1\| new/);
    assert.equal((await call('read', { path: 'large.txt' }, peer.id) as any).unchanged, undefined);
  }
  assert.equal((await call('read', { path: 'private.txt' }, a.id) as any).unchanged, true);
  assert.equal((await call('read', { path: 'private.txt' }, b.id) as any).unchanged, undefined);
  await call('hire', { ...team, seedFiles: ['shared.txt'], members: [{ ...member, name: 'later' }] });
  assert.match(runtime.get('later').initialMessage!, /1\| new/);
});

test('launch capacity uses weighted usage, updates on change and never triggers a premature warning', async () => {
  const capabilities = createOrgCapabilities();
  const tails: string[] = [];
  const systems = new Set<string>();
  const adapter: ModelAdapter = { complete: async request => {
    tails.push(request.messages.at(-1)!.content!);
    systems.add(request.messages[0]!.content!);
    const i = tails.length;
    const [name, args] = i === 1 ? ['members', {}] : i === 2
      ? ['hire', { members: [{ name: 'idle', model: 'm', instructions: 'go', start: 'standby', capabilities: [] }] }]
      : ['send', { to: 'user', content: 'done' }];
    const toolCalls = [{ id: `c${i}`, name, arguments: JSON.stringify(args) }, ...(name === 'send' ? [{ id: `sleep${i}`, name: 'sleep', arguments: '{}' }] : [])];
    return { message: { role: 'assistant', content: null, toolCalls },
      usage: { inputTokens: 70, cachedInputTokens: 70, outputTokens: 1, totalTokens: 71 } };
  } };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: fixtureRunner(adapter),
    limits: { maxConcurrent: 2, maxTurns: 3, maxMinions: 2, maxTokens: 100 } });
  await runtime.start({ name: 'root', model: 'm', instructions: 'go', capabilities: capabilities.map(c => ({ name: c.name, delegable: true })) });
  assert.equal((await runtime.run()).status, 'completed');
  assert.match(tails[0]!, /1\/2 concurrent.*remaining member creations: 1.*remaining wakes: 2/);
  assert.doesNotMatch(tails[0]!, /0–25% of 100/);
  assert.doesNotMatch(tails[1]!, /Team capacity/);
  assert.match(tails[2]!, /remaining member creations: 0/);
  assert.doesNotMatch(tails[2]!, /25–50% of 100/);
  assert.doesNotMatch(tails.join(''), /Budget critical/);
  assert.equal(systems.size, 1);
});

test('telemetry aggregates cachedInputTokens and reasoningTokens across summary, byMinion, and byModel', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cache-ledger-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const telemetry = new FileTelemetry(dir, { m: { inputCostPerMillion: 1, outputCostPerMillion: 2 } });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'm', usage: { inputTokens: 100, outputTokens: 30, totalTokens: 130, cachedInputTokens: 60, reasoningTokens: 15 } });
  telemetry.emit({ type: 'model.complete', minionId: 'a', model: 'm', usage: { inputTokens: 120, outputTokens: 20, totalTokens: 140, cachedInputTokens: 90, reasoningTokens: 5 } });
  const summary = await telemetry.finish();
  assert.equal(summary.usage.cachedInputTokens, 150);
  assert.equal(summary.usage.reasoningTokens, 20);
  assert.equal(summary.byMinion.a?.cachedInputTokens, 150);
  assert.equal(summary.byModel.m?.reasoningTokens, 20);
});

test('explicit reports and team status expose touchedFiles, and seedFiles primes CAS read state', async t => {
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
                { id: 'rw-c', name: 'write', arguments: JSON.stringify({ path: 'c.txt', content: 'c1\n' }) },
                { id: 'sp', name: 'hire', arguments: JSON.stringify({ members: [
                  { name: 'leaf-a', model: 'm', instructions: 'edit a', capabilities: ['read', 'edit', 'send', 'sleep'], initialMessage: 'fix a' },
                  { name: 'leaf-b', model: 'm', instructions: 'write b', capabilities: ['write', 'send', 'sleep'], initialMessage: 'make b' },
                  { name: 'leaf-c', model: 'm', instructions: 'edit c', capabilities: ['edit', 'send', 'sleep'], seedFiles: [{ path: 'c.txt' }], initialMessage: 'fix c' },
                ] }) },
                { id: 'wt', name: 'wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        rootSecondMessages = req.messages.filter(m => m.role === 'user').map(m => m.content ?? '');
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'verified' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (sys.includes('Current actor: leaf-a')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'ea', name: 'edit', arguments: JSON.stringify({ path: 'a.txt', oldText: 'a0', newText: 'a1' }) }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        return { message: { role: 'assistant', content: 'private leaf-a note', toolCalls: [{ id: 'report-a', name: 'send', arguments: JSON.stringify({ to: 'root', content: 'leaf-a updated a.txt' }) }, { id: 'sleep-a', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      if (sys.includes('Current actor: leaf-b')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                { id: 'wb', name: 'write', arguments: JSON.stringify({ path: 'b.txt', content: 'b1\n' }) },
                { id: 'sb', name: 'send', arguments: JSON.stringify({ to: 'root', content: 'leaf-b created b' }) },
                { id: 'sleep-b', name: 'sleep', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        }
        throw new Error('Unexpected model request after leaf-b slept');
      }
      if (sys.includes('Current actor: leaf-c')) {
        if (!req.messages.some(m => m.role === 'tool')) {
          return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'ec', name: 'edit', arguments: JSON.stringify({ path: 'c.txt', oldText: 'c1', newText: 'c2' }) }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
        }
        return { message: { role: 'assistant', content: 'private leaf-c note', toolCalls: [{ id: 'report-c', name: 'send', arguments: JSON.stringify({ to: 'root', content: 'leaf-c updated seeded c.txt' }) }, { id: 'sleep-c', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  const runtime = new Runtime({
    workspace: dir,
    capabilities,
    runner: fixtureRunner(adapter),
    touchedFiles: id => tracker.touchedFiles(id),
  });
  await runtime.start({ name: 'root', model: 'm', instructions: 'coordinate', capabilities: grants });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(await readFile(join(dir, 'c.txt'), 'utf8'), 'c2\n', 'seedFiles must prime CAS so child can edit parent-written file on step 1');
  const joined = rootSecondMessages.join('\n');
  assert.match(joined, /leaf-a updated a\.txt/);
  assert.match(joined, /leaf-a \(idle, contact, files: a\.txt\)/);
  assert.match(joined, /leaf-c updated seeded c\.txt/);
  assert.match(joined, /leaf-c \(idle, contact, files: c\.txt\)/);
  assert.match(joined, /leaf-b created b/);
  assert.doesNotMatch(joined, /\[Files touched by /);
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
                { id: 'sp', name: 'hire', arguments: JSON.stringify({ members: [{ name: 'gh-worker', model: 'm', instructions: 'use github', capabilities: ['bundle:github', 'sleep'], initialMessage: 'list issues' }] }) },
                { id: 'act', name: 'activate_tools', arguments: JSON.stringify({ bundle: 'github' }) },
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
                { id: 'wt', name: 'wait', arguments: '{}' },
              ],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'bundles ok' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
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
      return { message: { role: 'assistant', content: 'listed #1', toolCalls: [{ id: 'sleep-gh', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: fixtureRunner(adapter) });
  await runtime.start({
    name: 'root', model: 'm', instructions: 'coordinate',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true, ...(c.bundle ? { deferred: true } : {}) })),
  });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(rootSawCatalog, true, 'root must see deferred bundle catalog');
  assert.equal(rootToolSnapshots[0]!.includes('github.list_issues'), false, 'deferred tools must not be sent on step 1');
  assert.equal(rootToolSnapshots[1]!.includes('github.create_pr'), true, 'activated tools must appear on step 2');
  assert.deepEqual(childToolNames.sort(), ['github.create_pr', 'github.list_issues', 'sleep'], 'bundle:github delegation must activate tools for child');
  assert.deepEqual(ghCalls.sort(), ['list', 'pr']);
});

test('a legacy leader can activate and use deferred tools while only fully delegable bundles are advertised for delegation', async () => {
  const executed: string[] = [];
  const plugin = (name: string, bundle?: string) => ({
    name, bundle, description: name, parameters: {},
    execute: async (_: unknown, ctx: CapabilityContext) => { executed.push(ctx.minionId); return name; },
  });
  const capabilities = [
    ...createOrgCapabilities(), createDiscoveryCapability(), plugin('lookup', 'docs'), plugin('open', 'docs'),
    plugin('list', 'partial'), plugin('private', 'partial'), plugin('solo'),
  ];
  const requests: ModelRequest[] = [];
  const responses = [
    [
      { id: 'guess', name: 'open', arguments: '{}' }, { id: 'unknown', name: 'missing', arguments: '{}' },
      { id: 'activate', name: 'activate_tools', arguments: '{"bundle":"docs"}' }, { id: 'use-now', name: 'open', arguments: '{}' },
    ],
    [{ id: 'delegate', name: 'hire', arguments: JSON.stringify({
      stepBack: true, members: [{ name: 'worker', model: 'm', instructions: 'Use docs.', contacts: ['user'],
        capabilities: ['bundle:docs', 'send', 'sleep'] }],
    }) }],
    [{ id: 'use', name: 'open', arguments: '{}' }, { id: 'done', name: 'send', arguments: '{"to":"user","content":"done","sleep":true}' }],
  ];
  const runner = fixtureRunner({ async complete(req) {
    requests.push(req);
    return { message: { role: 'assistant', content: null, toolCalls: responses[requests.length - 1] },
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  } });
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner });
  await runtime.start({
    name: 'root', model: 'm', instructions: 'Coordinate.', metadata: { toolView: 'coordination' },
    capabilities: capabilities.map(({ name }) => ({ name, delegable: name !== 'private', deferred: ['open', 'list', 'solo'].includes(name) })),
  });
  assert.equal((await runtime.run()).status, 'completed');
  assert.equal(requests.length, 3);
  const prompt = requests[0]!.messages[0]!.content!;
  assert.match(prompt, /^Delegable bundles: bundle:docs$/m);
  assert.doesNotMatch(prompt, /bundle:partial|bundle:other|^Delegable capabilities: .*private/m);
  assert.match(prompt, /Deferred capability bundles:.*docs/);
  const initial = requests[0]!.capabilities.map(c => c.name);
  assert.ok(initial.includes('activate_tools') && initial.includes('lookup') && initial.includes('private'));
  assert.ok(!initial.includes('open'));
  const results = requests[1]!.messages.filter(m => m.role === 'tool');
  assert.match(results.find(m => m.toolCallId === 'guess')!.content!, /deferred bundle .*docs.*activate_tools/);
  assert.match(results.find(m => m.toolCallId === 'unknown')!.content!, /is not granted/);
  assert.ok(requests[1]!.capabilities.some(c => c.name === 'open'));
  assert.deepEqual(requests[2]!.capabilities.map(c => c.name), ['lookup', 'open', 'send', 'sleep']);
  assert.deepEqual(executed, ['minion-0', 'minion-1']);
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
  const summary = { runId: 'run-t1', modelRequests: 2, usage: { totalTokens: 7700 }, estimatedCost: 0.015, savedCacheCost: 0 };
  await writeFile(join(dir, 'summary.json'), JSON.stringify(summary));
  const report = await analyzeRun(dir);
  assert.match(renderTraceText(report), /Estimated cost: \$0\.015000/);
  assert.match(renderTraceHtml(report), /cache savings \$0\.000000/);
  await writeFile(join(dir, 'summary.json'), JSON.stringify({ ...summary, runId: 'other' }));
  assert.equal((await analyzeRun(dir)).totals.estimatedCost, undefined);
  assert.equal(report.status, 'completed');
  assert.equal(report.bottlenecks[0]?.step, 2);
  assert.equal(report.cacheDrops.length, 1, 'drop from 2500 -> 500 must be flagged');
  assert.equal(report.cacheDrops[0]?.step, 2);
  assert.equal(report.totals.lastCacheHitRate, 12.5);
  const text = renderTraceText(report);
  assert.match(text, /ClawMinions Trace: run-t1/);
  assert.match(text, /cached=3,000 \(12\.5%\/42\.9%\)/);
  assert.match(text, /KV Cache Drops \(1\)/);
  const html = renderTraceHtml(report);
  assert.match(html, /<!doctype html>/i);
  assert.match(html, /Concurrent Swimlanes/);
  assert.match(html, /2,500 → 500/);
  assert.equal(report.team, undefined);
  const teamEvents = [
    { type: 'minion.spawn', minionId: 'minion-0', data: { parentId: null } },
    events[2],
    { type: 'tool.complete', minionId: 'minion-0', data: { name: 'workspace.shell' } },
    ...['a', 'a', 'b'].map(target => ({ type: 'tool.complete', minionId: 'minion-0', data: { name: 'workspace.read', target } })),
    ...['one', 'two'].map(minionId => ({ type: 'minion.spawn', minionId, data: { parentId: 'minion-0' } })),
    { ...events[2], minionId: 'one' },
    { type: 'tool.complete', minionId: 'one', data: { name: 'workspace.read', target: 'a' } },
    { type: 'mailbox.send', minionId: 'minion-0', data: { to: 'one' } },
    { type: 'mailbox.send', minionId: 'one', data: { to: 'two' } },
    { type: 'wait.settled', minionId: 'two' },
    { type: 'runtime.complete', minionId: 'two' },
  ];
  await writeFile(join(dir, 'events.jsonl'), teamEvents.map(e => JSON.stringify({ timestamp: iso(0), ...e })).join('\n'));
  const collaborative = await analyzeRun(dir);
  assert.deepEqual(collaborative.team, { rootTokenSharePct: 50, readsBeforeFirstSpawn: 3, workspaceCallsBeforeFirstSpawn: 4, sharedReadTargets: 1,
    peerMessages: 1, waitsSettled: 1 });
  assert.match(renderTraceText(collaborative), /readsBeforeSpawn=3/);
  assert.match(renderTraceHtml(collaborative), /peerMessages=1.*waitsSettled=1/);

  // Provider without cloud cache telemetry reports "-" instead of 0% / steady
  const dirNoCache = await mkdtemp(join(tmpdir(), 'claw-trace-nocache-'));
  t.after(() => rm(dirNoCache, { recursive: true, force: true }));
  const noCacheEvents = [
    { runId: 'run-nc', type: 'runtime.start', minionId: 'm0', timestamp: iso(0) },
    { runId: 'run-nc', type: 'minion.wake', minionId: 'm0', model: 'm', timestamp: iso(10) },
    { runId: 'run-nc', type: 'model.complete', minionId: 'm0', model: 'm', durationMs: 500, usage: { inputTokens: 1500, outputTokens: 100, totalTokens: 1600 }, data: { step: 1 }, timestamp: iso(510) },
    { runId: 'run-nc', type: 'runtime.complete', minionId: 'm0', timestamp: iso(520) },
  ];
  await writeFile(join(dirNoCache, 'events.jsonl'), `${noCacheEvents.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  const ncReport = await analyzeRun(dirNoCache);
  assert.equal(ncReport.totals.cacheReported, false);
  assert.equal(ncReport.totals.cacheHitRate, null);
  assert.match(renderTraceText(ncReport), /cached=- \| uncachedIn=1,500/);
  assert.match(renderTraceText(ncReport), /cloud provider did not report cache usage/);

  // Out-of-order timestamps, stable ties and no final newline; no state.json needed.
  const steps = [9, 10, 10, 5, 20, 1, 30].map((durationMs, i) => JSON.stringify({
    type: 'model.complete', timestamp: iso(100 - i), durationMs, minionId: 'm',
    usage: { inputTokens: 2000, outputTokens: 1, totalTokens: 2001, cachedInputTokens: i === 0 ? 1500 : 0 },
  }));
  const file = join(dirNoCache, 'events.jsonl');
  await writeFile(file, steps.join('\r\n'));
  const outOfOrder = await analyzeRun(dirNoCache);
  assert.equal(outOfOrder.wallMs, 6);
  assert.equal(outOfOrder.cacheDrops.length, 1, 'sustained zero cache is one drop');
  assert.equal(outOfOrder.minions[0]!.spans[0]!.startMs, 0);
  assert.deepEqual(outOfOrder.bottlenecks.map(b => b.step), [7, 5, 2, 3, 1]);
  await writeFile(file, '\nnot JSON\n');
  await assert.rejects(analyzeRun(dirNoCache), /events\.jsonl:2/);
});

test('writablePaths isolates concurrent worker scopes while integrator writes final artifacts and replies to user', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-scope-')); t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'app.test.mjs'), 'import assert from "node:assert/strict";\nimport { add } from "./pkg/math.mjs";\nassert.equal(add(2, 3), 5);\n', 'utf8');
  const tracker = new WorkspaceTracker();
  const capabilities = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  let workerScopeError = '';
  let workerProtectedError = '';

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
              name: 'hire',
              arguments: JSON.stringify({
                members: [
                  {
                    name: 'math-worker',
                    model: 'm',
                    writablePaths: ['pkg/**', '!**/*.test.mjs'],
                    capabilities: ['write', 'shell', 'sleep'],
                    instructions: 'implement pkg/math.mjs',
                  },
                  {
                    name: 'integrator',
                    model: 'm',
                    writablePaths: ['!**/*.test.mjs'],
                    waitFor: ['math-worker'],
                    contacts: ['user'],
                    capabilities: ['read', 'write', 'edit', 'send', 'sleep'],
                    instructions: 'verify and reply to user',
                  },
                ],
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
                { id: 'w-out', name: 'write', arguments: JSON.stringify({ path: 'NOTES.md', content: 'nope' }) },
                { id: 'w-prot', name: 'write', arguments: JSON.stringify({ path: 'pkg/unit.test.mjs', content: 'nope' }) },
                { id: 'w-ok', name: 'write', arguments: JSON.stringify({ path: 'pkg/math.mjs', content: 'export const add = (a, b) => a + b;\n' }) },
              ],
            },
            usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
          };
        }
        workerScopeError = toolResults[0]!;
        workerProtectedError = toolResults[1]!;
        return { message: { role: 'assistant', content: 'math-worker finished', toolCalls: [{ id: 'sleep-math', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } };
      }
      if (sys.includes('Current actor: integrator')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'write-notes', name: 'write', arguments: JSON.stringify({ path: 'NOTES.md', content: 'Clean release notes ($29).\n' }) },
              { id: 'final-done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'verified and delivered' }) },
              { id: 'sleep-integrator', name: 'sleep', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };

  const runtime = new Runtime({ workspace: dir, capabilities, runner: fixtureRunner(adapter), touchedFiles: id => tracker.touchedFiles(id) });
  await runtime.start({ name: 'initial', model: 'm', instructions: 'coordinate', capabilities: grants });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'verified and delivered');
  const parseErr = (raw: string): string => JSON.parse(raw.split(/\n+\[Runtime/)[0]!).error as string;
  assert.match(parseErr(workerScopeError), /Write scope violation: "NOTES\.md"/);
  assert.match(parseErr(workerProtectedError), /Write scope violation: "pkg\/unit\.test\.mjs"/);
});

test('cachedInputCostPerMillion discounts KV-cached tokens in ledger, loadConfig rejects unknown keys, root barrel exports SDK, and MCP stdio/HTTP bridges lazy-activate via bundles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-mcp-cfg-'));
  let mcpHandle: Awaited<ReturnType<typeof connectMcpCapabilities>> | undefined;
  let httpSrv: ReturnType<typeof createServer> | undefined;
  t.after(async () => {
    await mcpHandle?.close();
    if (httpSrv) {
      httpSrv.closeAllConnections();
      await new Promise<void>(resolve => httpSrv!.close(() => resolve()));
    }
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Root barrel SDK check
  assert.equal(rootBarrel.Runtime, Runtime);
  assert.equal(rootBarrel.LlmRunner, ProductionRunner);
  assert.equal(rootBarrel.connectMcpCapabilities, connectMcpCapabilities);

  // 2. Discounted cachedInputCostPerMillion & cacheWriteCostPerMillion in FileTelemetry
  const telemetry = new FileTelemetry(dir, {
    tiered: { inputCostPerMillion: 2, cachedInputCostPerMillion: 0.2, cacheWriteCostPerMillion: 2.5, outputCostPerMillion: 8 },
  });
  // 1,000,000 input (700,000 cached @ $0.2 = $0.14; 100,000 cacheWrite @ $2.5 = $0.25; 200,000 uncached @ $2 = $0.40 -> $0.79) + 100,000 output @ $8 ($0.80) = $1.59
  telemetry.emit({
    type: 'model.complete',
    minionId: 'm0',
    model: 'tiered',
    usage: { inputTokens: 1_000_000, cachedInputTokens: 700_000, cacheWriteInputTokens: 100_000, outputTokens: 100_000, totalTokens: 1_100_000 },
  });
  const tieredSummary = telemetry.summary();
  assert.equal(tieredSummary.pricingConfigured, true);
  assert.ok(tieredSummary.estimatedCost !== null && Math.abs(tieredSummary.estimatedCost - 1.59) < 1e-9);
  // Saved cache cost: 700,000 * ($2 - $0.2) / 1e6 = $1.26
  assert.ok(tieredSummary.savedCacheCost !== null && Math.abs(tieredSummary.savedCacheCost - 1.26) < 1e-9);

  // 3. Strict unknown-key rejection in loadConfig
  const badRootCfg = join(dir, 'bad-root.json');
  await writeFile(badRootCfg, JSON.stringify({ defaultModel: 'a', models: { a: { model: 'x' } }, typoField: 123 }));
  await assert.rejects(loadConfig(badRootCfg), /Unknown configuration key: typoField/);
  const badModelCfg = join(dir, 'bad-model.json');
  await writeFile(badModelCfg, JSON.stringify({ defaultModel: 'a', models: { a: { model: 'x', thinkingLevels: ['old'] } } }));
  await assert.rejects(loadConfig(badModelCfg), /Unknown model configuration key: models\.a\.thinkingLevels/);

  // 4. Zero-dependency MCP bridge over BOTH stdio subprocess and Streamable HTTP (SSE + mcp-session-id)
  const stdioScript = join(dir, 'mock-mcp-stdio.mjs');
  await writeFile(stdioScript, [
    'import readline from "node:readline";',
    'const rl = readline.createInterface({ input: process.stdin });',
    'rl.on("line", line => {',
    '  if (!line.trim()) return;',
    '  const msg = JSON.parse(line);',
    '  if (msg.id === undefined) return;',
    '  if (msg.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "mock-stdio" } } }) + "\\n");',
    '  else if (msg.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "lookup", description: "Lookup doc", inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] }, annotations: { readOnlyHint: true } }] } }) + "\\n");',
    '  else if (msg.method === "tools/call") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `stdio:${msg.params.arguments.q}` }] } }) + "\\n");',
    '});',
  ].join('\n'), 'utf8');

  let seenSessionHeader = '';
  const deletes: unknown[] = [];
  const httpServer = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (req.method === 'DELETE') {
      deletes.push([req.url, req.headers['mcp-session-id'], req.headers.authorization, raw]);
      res.writeHead(405).end('Not supported');
      return;
    }
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      if (req.url === '/mcp') res.setHeader('mcp-session-id', 'sess-42');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }));
      return;
    }
    seenSessionHeader = String(req.headers['mcp-session-id'] ?? '');
    if (msg.id === undefined) { res.statusCode = 202; res.end(); return; }
    if (msg.method === 'tools/list') {
      res.setHeader('content-type', 'text/event-stream');
      res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'calc', description: 'Compute sum', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } }] } })}\n\n`);
      return;
    }
    if (msg.method === 'tools/call') {
      const { a, b } = msg.params.arguments;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `sum=${a + b}` }] } }));
      return;
    }
  });
  httpServer.listen(0, '127.0.0.1'); await once(httpServer, 'listening');
  httpSrv = httpServer;
  const httpAddr = httpServer.address(); assert.ok(httpAddr && typeof httpAddr !== 'string');

  const mcp = await connectMcpCapabilities({
    docs: { command: process.execPath, args: [stdioScript] },
    math: { url: `http://127.0.0.1:${httpAddr.port}/mcp`, headers: { Authorization: 'Bearer test' } },
  }, { workspace: dir });
  mcpHandle = mcp;

  assert.equal(mcp.capabilities.length, 2);
  const docsTool = mcp.capabilities.find(c => c.name === 'mcp__docs__lookup')!;
  const mathTool = mcp.capabilities.find(c => c.name === 'mcp__math__calc')!;
  assert.equal(docsTool.bundle, 'docs');
  assert.equal(docsTool.readOnly, true);
  assert.equal(mathTool.bundle, 'math');
  assert.equal(seenSessionHeader, 'sess-42');

  // Verify deferred bundle integration: 0 MCP schemas on step 1 -> activate_tools({ bundle: "docs" }) -> execute on step 2!
  const allCaps = [...createOrgCapabilities(), ...mcp.capabilities, createDiscoveryCapability()];
  let step = 0;
  const schemaCounts: number[] = [];
  const adapter: ModelAdapter = {
    async complete(req) {
      step++;
      schemaCounts.push(req.capabilities.filter(c => c.name.startsWith('mcp__')).length);
      if (step === 1) {
        assert.match(req.messages[0]?.content ?? '', /Deferred capability bundles.*docs \(1 tools\), math \(1 tools\)/);
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'act', name: 'activate_tools', arguments: '{"bundle":"docs"}' }] },
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        };
      }
      if (step === 2) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'call-mcp', name: 'mcp__docs__lookup', arguments: '{"q":"claw"}' }] },
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        };
      }
      const tool = req.messages.find(m => m.role === 'tool' && m.toolCallId === 'call-mcp')!;
      // Simulate forwarding the tool body, not the ephemeral runtime status on the wire.
      const mcpOut = tool.content!.slice(0, tool.bodyLength);
      assert.equal(mcpOut, 'stdio:claw');
      return {
        message: { role: 'assistant', content: null, toolCalls: [{ id: 'fin', name: 'send', arguments: JSON.stringify({ to: 'user', content: mcpOut }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }] },
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      };
    },
  };
  const runtime = new Runtime({ workspace: dir, capabilities: allCaps, runner: fixtureRunner(adapter) });
  await runtime.start({
    name: 'initial', model: 'm', instructions: 'use mcp',
    capabilities: allCaps.map(c => ({ name: c.name, delegable: true, ...(c.bundle ? { deferred: true } : {}) })),
  });
  const runRes = await runtime.run();
  assert.equal(runRes.status, 'completed');
  assert.equal(runRes.output, 'stdio:claw');
  assert.deepEqual(schemaCounts, [0, 1, 1], 'MCP tool schemas stay omitted until activated');
  assert.equal(await mathTool.execute({ a: 19, b: 23 }, { minionId: 'm0', workspace: dir, signal: new AbortController().signal, runtime, emit: () => {} }), 'sum=42');
  await Promise.all([mcp.close(), mcp.close()]);
  const stateless = await connectMcpCapabilities({ math: { url: `http://127.0.0.1:${httpAddr.port}/stateless` } });
  await stateless.close();
  assert.deepEqual(deletes, [['/mcp', 'sess-42', 'Bearer test', '']]);
});

test('workspace.denied & workspace.conflict emit structured events, FileTelemetry streams onPersistState, and ClawPlugin composes capabilities/snapshots/runners', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plugin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Verify workspace.denied (B5) and workspace.conflict (B6)
  const tracker = new WorkspaceTracker();
  const wsCaps = createWorkspaceCapabilities({ tracker });
  const writeTool = wsCaps.find(c => c.name === 'write')!;
  const readTool = wsCaps.find(c => c.name === 'read')!;
  const emittedWs: Array<{ type: string; minionId?: string; data?: Record<string, unknown> }> = [];
  const makeCtx = (minionId: string, writablePaths?: string[]): CapabilityContext => ({
    minionId,
    workspace: dir,
    signal: new AbortController().signal,
    emit: ev => emittedWs.push({ type: ev.type, minionId, data: ev.data as Record<string, unknown> | undefined }),
    runtime: {
      get: () => ({ id: minionId, name: minionId, model: 'm', instructions: '', capabilities: [], status: 'running', history: [], writablePaths }),
    } as any,
  });

  // Out-of-scope write -> emits workspace.denied before throwing
  await assert.rejects(
    writeTool.execute({ path: 'src/backend/db.ts', content: 'x' }, makeCtx('m-ui', ['src/frontend'])),
    /writablePaths/,
  );
  const deniedEv = emittedWs.find(e => e.type === 'workspace.denied');
  assert.ok(deniedEv);
  assert.equal(deniedEv.minionId, 'm-ui');
  assert.equal(deniedEv.data?.path, 'src/backend/db.ts');
  assert.deepEqual(deniedEv.data?.writablePaths, ['src/frontend']);

  // Concurrent CAS conflict -> emits workspace.conflict before throwing
  await writeTool.execute({ path: 'shared.txt', content: 'v1\n' }, makeCtx('m-1'));
  await readTool.execute({ path: 'shared.txt' }, makeCtx('m-2'));
  await writeTool.execute({ path: 'shared.txt', content: 'v2 by m-1\n' }, makeCtx('m-1'));
  await assert.rejects(
    writeTool.execute({ path: 'shared.txt', content: 'stale overwrite\n' }, makeCtx('m-2')),
    /modified by m-1/i,
  );
  const conflictEv = emittedWs.find(e => e.type === 'workspace.conflict');
  assert.ok(conflictEv);
  assert.equal(conflictEv.minionId, 'm-2');
  assert.equal(conflictEv.data?.path, 'shared.txt');
  assert.equal(conflictEv.data?.lastWriter, 'm-1');
  assert.equal(conflictEv.data?.expectedVersion, 1);
  assert.equal(conflictEv.data?.actualVersion, 2);

  // 2. Verify FileTelemetry onPersistState (B4.2) and opt-in org.notify_user (P2.2)
  const inMemoryStates: Array<Record<string, unknown>> = [];
  const ledgerDir = join(dir, 'ledger');
  const telemetry = new FileTelemetry(ledgerDir, {}, undefined, {
    runId: 'run-live-1',
    onPersistState: state => inMemoryStates.push(state as Record<string, unknown>),
  });
  telemetry.persistState({ rootId: 'minion-0', status: 'running' });
  assert.equal(inMemoryStates.length, 1);
  assert.equal(inMemoryStates[0]?.runId, 'run-live-1');
  assert.equal(inMemoryStates[0]?.status, 'running');

  assert.ok(!createOrgCapabilities().some(c => c.name === 'notify_user'), 'progress notifications are opt-in');
  const notifyCap = rootBarrel.createNotifyUserCapability();
  assert.equal(notifyCap.readOnly, true);
  let notifiedMsg = '';
  await notifyCap.execute({ message: 'Phase 1 schema ready' }, {
    ...makeCtx('m-lead'),
    emit: ev => { if (ev.type === 'user.notify') notifiedMsg = String(ev.data?.message ?? ''); },
  });
  assert.equal(notifiedMsg, 'Phase 1 schema ready');

  // 3. Verify loadConfig accepts ui + plugins + custom plugin snapshot mode, and loadPluginModule + PluginRegistry lifecycle
  const pluginPath = join(dir, 'custom-plugin.mjs');
  await writeFile(pluginPath, `
    export let disposed = false;
    export default {
      name: 'demo-extension',
      setup(api) {
        api.addCapability({
          name: 'ext.echo',
          bundle: 'ext',
          description: 'Echo from plugin',
          readOnly: true,
          parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
          execute: async (args) => ({ echoed: args.msg }),
        }, { immediate: true });
        api.addSnapshotMode('mem-snap', () => ({
          capture: async (label) => 'snap-' + (label || 'default'),
          restore: async () => {},
          diff: async () => 'M demo.txt',
        }));
        api.setRunner((defaultRunner) => ({
          run: async (ctx) => {
            ctx.emit({ type: 'plugin.hook', data: { actor: ctx.minion.name } });
            return defaultRunner.run(ctx);
          },
        }));
        return () => { disposed = true; };
      }
    };
  `, 'utf8');

  const cfgPath = join(dir, 'claw.ui.json');
  await writeFile(cfgPath, JSON.stringify({
    defaultModel: 'm',
    models: { m: { model: 'gpt-test', baseUrl: 'http://127.0.0.1:9/v1' } },
    snapshot: 'mem-snap',
    plugins: [pluginPath],
    ui: { preset: 'ocean', avatarPreset: 'kaomoji' },
  }), 'utf8');
  const loadedCfg = await loadConfig(cfgPath);
  assert.deepEqual(loadedCfg.ui, { preset: 'ocean', avatarPreset: 'kaomoji' });
  assert.deepEqual(loadedCfg.plugins, [pluginPath]);

  const registry = new rootBarrel.PluginRegistry();
  const mod = await rootBarrel.loadPluginModule(pluginPath);
  await registry.apply(mod, loadedCfg, dir);
  assert.equal(registry.capabilities.length, 1);
  assert.equal(registry.immediateCapabilityNames.has('ext.echo'), true);
  assert.equal(registry.snapshotModes.has('mem-snap'), true);
  const snapAdapter = registry.snapshotModes.get('mem-snap')!(dir, loadedCfg);
  assert.equal(await snapAdapter.capture('chk'), 'snap-chk');
  const hookEvents: string[] = [];
  const wrappedRunner = registry.buildRunner({ run: async () => ({ text: 'ok' }) }, {} as ModelAdapter, loadedCfg);
  await wrappedRunner.run({
    minion: { id: 'm0', name: 'root', model: 'm', instructions: '', capabilities: [], status: 'running', history: [] },
    messages: [], capabilities: [], workspace: dir, signal: new AbortController().signal,
    invoke: async () => ({}), drainMessages: () => [], emit: ev => hookEvents.push(ev.type),
  });
  assert.deepEqual(hookEvents, ['plugin.hook']);
  await registry.dispose();
  const importedPlugin = await import(new URL(`file:///${pluginPath.replace(/\\/g, '/')}`).href);
  assert.equal(importedPlugin.disposed, true);
});

test('hire supports stepBack:true and gate for zero-overhead single-worker delivery handoff', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-spawn-stepback-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tracker = new WorkspaceTracker();
  const capabilities = [
    ...createWorkspaceCapabilities({ tracker }),
    ...createOrgCapabilities(undefined, { tracker }),
  ];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  const callsByActor: Record<string, number> = {};
  const yields: Array<{ minionId?: string; reason?: unknown }> = [];
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.includes('Current actor: root') ? 'root' : 'solo-worker';
      callsByActor[actor] = (callsByActor[actor] ?? 0) + 1;
      if (actor === 'root') {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'sp-1',
              name: 'hire',
              arguments: JSON.stringify({
                members: [{
                  name: 'solo-worker', model: 'worker', instructions: 'Write plan.md and reply to user.',
                  contacts: ['user'], capabilities: ['write', 'send', 'sleep'],
                }],
                stepBack: true,
              }),
            }],
          },
          usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [
            { id: 'w-1', name: 'write', arguments: JSON.stringify({ path: 'plan.md', content: '# Ready\n' }) },
            { id: 'c-1', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Delivered by single worker' }) },
            { id: 'sleep-worker', name: 'sleep', arguments: '{}' },
          ],
        },
        usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
      };
    },
  };
  const runtime = new Runtime({
    workspace: dir,
    capabilities,
    runner: fixtureRunner(adapter),
    validModels: ['planner', 'worker'],
    telemetry: {
      emit: ev => {
        if (ev.type === 'runner.yield') yields.push({ minionId: ev.minionId, reason: ev.data?.reason });
      },
    },
  });
  await runtime.start({ name: 'root', model: 'planner', instructions: 'Delegate cleanly', capabilities: grants });
  const res = await runtime.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'Delivered by single worker');
  assert.deepEqual(callsByActor, { root: 1, 'solo-worker': 1 }, 'root must step back immediately after 1 request');
  assert.ok(yields.some(y => y.reason === 'stepped_back'));
});

test('default orchestrator instructions are embedded, trace renders avgTtftMs, and MCP servers connect concurrently', async t => {
  // 1. Default instructions work without an external asset; explicit prompt files still override them.
  assert.equal(DEFAULT_PRIME_PROMPT, "You organize a team to complete the user's goal.\nGive each member the contacts and capabilities it needs, so the team works as efficiently as possible and keeps itself running.\nYou don't need to do the work yourself. You manage the team.\n");
  assert.equal(await loadPrimeInstructions(), DEFAULT_PRIME_PROMPT);
  const promptDir = await mkdtemp(join(tmpdir(), 'claw-prime-'));
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const promptFile = join(promptDir, 'custom.txt');
  await writeFile(promptFile, 'Custom orchestrator instructions.\n');
  assert.equal(await loadPrimeInstructions(promptFile), 'Custom orchestrator instructions.\n');

  // 2. Verify trace analyzer aggregates avgTtftMs and bottleneck ttftMs
  const traceDir = await mkdtemp(join(tmpdir(), 'claw-trace-ttft-'));
  t.after(() => rm(traceDir, { recursive: true, force: true }));
  const t0 = Date.parse('2026-01-01T00:00:00.000Z');
  const iso = (ms: number) => new Date(t0 + ms).toISOString();
  await writeFile(join(traceDir, 'events.jsonl'), [
    JSON.stringify({ runId: 'ttft-run', type: 'minion.wake', minionId: 'minion-0', timestamp: iso(0) }),
    JSON.stringify({ runId: 'ttft-run', type: 'model.complete', minionId: 'minion-0', model: 'fast', timestamp: iso(1200), durationMs: 1200, usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, data: { step: 1, ttftMs: 240 } }),
    JSON.stringify({ runId: 'ttft-run', type: 'model.complete', minionId: 'minion-0', model: 'fast', timestamp: iso(3000), durationMs: 1800, usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 }, data: { step: 2, ttftMs: 360 } }),
    JSON.stringify({ runId: 'ttft-run', type: 'runtime.complete', minionId: 'minion-0', timestamp: iso(3100) }),
  ].join('\n') + '\n', 'utf8');
  const report = await analyzeRun(traceDir);
  assert.equal(report.totals.avgTtftMs, 300);
  assert.equal(report.bottlenecks[0]!.ttftMs, 360);
  assert.match(renderTraceText(report), /avgTtft=300ms/);
  assert.match(renderTraceText(report), /ttft 360ms/);
  assert.match(renderTraceHtml(report), /\(360ms\)/);

  // 3. Verify multiple HTTP MCP servers connect concurrently while preserving declaration order
  let inFlight = 0;
  let peakInFlight = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const rpc = JSON.parse(raw) as { id?: number; method?: string };
    if (rpc.method === 'initialize') {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 60));
      inFlight--;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'slow', version: '1.0' } } }));
      return;
    }
    if (rpc.method === 'tools/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } }));
      return;
    }
    res.statusCode = 202;
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const mcpUrl = `http://127.0.0.1:${port}/mcp`;
  const session = await connectMcpCapabilities({
    alpha: { url: mcpUrl },
    beta: { url: mcpUrl },
  });
  t.after(() => session.close());
  assert.equal(peakInFlight, 2, 'MCP servers should initialize concurrently');
  assert.deepEqual(session.statuses.map(s => s.name), ['alpha', 'beta'], 'declaration order must be preserved');
});

test('scaffolded limits default to 0 (unlimited), FileTelemetry persistStateAsync reports cumulativeUsage, and StdioMcpClient executes .cmd/.sh shims', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-unbounded-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. Freshly scaffolded ~/.clawminions/limits.json defaults scale/cost caps to 0 (unlimited) and unified 16k/120s workspace defaults
  const homeDir = join(root, 'home');
  await rootBarrel.ensureClawHomeScaffold(homeDir);
  const scaffoldedLimits = await rootBarrel.loadLimitsFile(join(homeDir, 'limits.json'));
  assert.deepEqual(scaffoldedLimits.limits, {
    maxMinions: 0,
    maxConcurrent: 5,
    maxTurns: 0,
    maxTokens: 0,
    maxDeadlockWakeups: 1,
  });
  // A fresh file must not pin an explicit zero that disables automatic warnings when a cap is added.
  assert.equal(rootBarrel.mergeLimitsConfigs([scaffoldedLimits]).limits?.warnTokens, 0);
  assert.equal(scaffoldedLimits.maxSteps, 0);
  assert.equal(scaffoldedLimits.maxOutputChars, 16_000);
  assert.equal(scaffoldedLimits.commandTimeoutMs, 120_000);

  // 2. FileTelemetry persistStateAsync streams onPersistState immediately, flushes state.json asynchronously, and computes cumulativeUsage
  const ledgerDir = join(root, 'ledger');
  const streamed: Array<Record<string, unknown>> = [];
  const telemetry = new FileTelemetry(ledgerDir, {}, undefined, {
    runId: 'resumed-run-2',
    priorUsage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedInputTokens: 600 },
    onPersistState: st => streamed.push(st as Record<string, unknown>),
  });
  const flushPromise = telemetry.persistStateAsync({ rootId: 'minion-0', status: 'running' });
  assert.equal(streamed.length, 1, 'onPersistState fires immediately without waiting for disk');
  await flushPromise;
  const diskState = JSON.parse(await readFile(join(ledgerDir, 'state.json'), 'utf8'));
  assert.equal(diskState.runId, 'resumed-run-2');

  telemetry.emit({
    type: 'model.complete',
    minionId: 'minion-0',
    model: 'm',
    usage: { inputTokens: 300, outputTokens: 50, totalTokens: 350, cachedInputTokens: 200 },
  });
  const summary = await telemetry.finish();
  assert.equal(summary.usage.totalTokens, 350);
  assert.equal(summary.priorUsage?.totalTokens, 1200);
  assert.equal(summary.cumulativeUsage?.totalTokens, 1550);
  assert.equal(summary.cumulativeUsage?.cachedInputTokens, 800);

  // 3. StdioMcpClient spawns a .cmd shim on Windows (or .sh shim on POSIX) with spaced args and closes cleanly
  const mcpServerJs = join(root, 'shim server.mjs');
  await writeFile(mcpServerJs, `
    import { createInterface } from 'node:readline';
    const tag = process.argv[2] ?? 'none';
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'shim', version: '1.0' } } }) + '\\n');
      } else if (msg.method === 'tools/list') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo_tag', description: 'Echo shim tag', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'SHIM:' + tag }] } }) + '\\n');
      }
    });
  `, 'utf8');

  const isWin = process.platform === 'win32';
  const shimPath = join(root, isWin ? 'mcp-wrapper.cmd' : 'mcp-wrapper.sh');
  if (isWin) {
    await writeFile(shimPath, `@echo off\r\n"${process.execPath}" "%~dp0shim server.mjs" %*\r\n`, 'utf8');
  } else {
    const { chmod } = await import('node:fs/promises');
    await writeFile(shimPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${mcpServerJs}" "$@"\n`, 'utf8');
    await chmod(shimPath, 0o755);
  }

  const mcp = await connectMcpCapabilities({
    shimmed: { command: shimPath, args: ['hello world'], deferred: false },
  });
  try {
    assert.equal(mcp.statuses[0]?.connected, true);
    const echoCap = mcp.capabilities.find(c => c.name === 'mcp__shimmed__echo_tag')!;
    assert.ok(echoCap);
    assert.equal(echoCap.readOnly, true);
    const out = await echoCap.execute({}, {
      minionId: 'm-0',
      workspace: root,
      signal: new AbortController().signal,
      runtime: null as never,
      emit: () => {},
    });
    assert.equal(out, 'SHIM:hello world');
  } finally {
    await mcp.close();
  }
});

test('scoped org.restore (scope:"target") reverts only target minion files without clobbering concurrent teammates', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-scoped-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'a.txt'), 'a0\n', 'utf8');
  await writeFile(join(dir, 'b.txt'), 'b0\n', 'utf8');

  const snapshot = createSnapshotAdapter(dir, 'git-shadow');
  const tracker = new WorkspaceTracker();
  const wsTools = createWorkspaceCapabilities({ tracker });
  const orgTools = createOrgCapabilities(snapshot, { tracker });
  const capabilities = [...wsTools, ...orgTools];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));

  const runtime = new Runtime({ workspace: dir, capabilities, runner: { run: async () => ({}) }, touchedFiles: id => tracker.touchedFiles(id) });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'coord', capabilities: grants });
  const workerA = await runtime.spawn(root.id, { name: 'worker-a', model: 'm', instructions: 'a', capabilities: [{ name: 'read', delegable: false }, { name: 'write', delegable: false }], start: 'standby' });
  const workerB = await runtime.spawn(root.id, { name: 'worker-b', model: 'm', instructions: 'b', capabilities: [{ name: 'write', delegable: false }], start: 'standby' });

  const callAs = (minionId: string, name: string, args: Record<string, unknown>) =>
    capabilities.find(c => c.name === name)!.execute(args, { minionId, workspace: dir, signal: new AbortController().signal, runtime, emit: () => {} });

  // Capture baseline snapshot s0
  const { id: s0 } = await callAs(root.id, 'snapshot', { label: 'base' }) as { id: string };

  // Worker A reads & corrupts a.txt + creates a-junk.txt; Worker B concurrently produces valid b.txt + b-new.txt
  await callAs(workerA.id, 'read', { path: 'a.txt' });
  await callAs(workerA.id, 'write', { path: 'a.txt', content: 'a-broken\n' });
  await callAs(workerA.id, 'write', { path: 'a-junk.txt', content: 'temp\n' });
  await callAs(workerB.id, 'write', { path: 'b.txt', content: 'b-good\n' });
  await callAs(workerB.id, 'write', { path: 'b-new.txt', content: 'kept\n' });

  // Scoped restore on worker-a reverts ONLY a.txt & removes a-junk.txt; worker-b's files stay untouched!
  const res = await callAs(root.id, 'restore', {
    snapshotId: s0,
    targetId: workerA.id,
    scope: 'target',
    lesson: 'Fix a.txt cleanly without touching b.txt',
  }) as { restored: boolean; restoredPaths?: string[] };
  assert.equal(res.restored, true);
  assert.deepEqual(res.restoredPaths, ['a-junk.txt', 'a.txt']);
  assert.equal(await readFile(join(dir, 'a.txt'), 'utf8'), 'a0\n', 'target file must be restored');
  await assert.rejects(readFile(join(dir, 'a-junk.txt'), 'utf8'), /ENOENT/, 'target-created file must be removed');
  assert.equal(await readFile(join(dir, 'b.txt'), 'utf8'), 'b-good\n', 'teammate file must remain untouched');
  assert.equal(await readFile(join(dir, 'b-new.txt'), 'utf8'), 'kept\n', 'teammate new file must remain untouched');

  // After scoped restore, worker-a's Delta Read cache is cleared so reading a.txt returns full text, not stale dedup!
  const freshRead = await callAs(workerA.id, 'read', { path: 'a.txt' }) as { content: string; unchanged?: boolean };
  assert.equal(freshRead.unchanged, undefined);
  assert.equal(freshRead.content, '1| a0\n');
});

test('WorkspaceTracker.recordDelete tracks unread shell-deleted files and scoped restore(scope:"target") recovers them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-delete-restore-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'untouched-then-deleted.txt'), 'important-data\n', 'utf8');
  await writeFile(join(dir, 'peer-kept.txt'), 'peer-v0\n', 'utf8');

  const snapshot = createSnapshotAdapter(dir, 'git-shadow');
  const tracker = new WorkspaceTracker();
  const wsTools = createWorkspaceCapabilities({ tracker });
  const orgTools = createOrgCapabilities(snapshot, { tracker });
  const capabilities = [...wsTools, ...orgTools];
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));

  const runtime = new Runtime({ workspace: dir, capabilities, runner: { run: async () => ({}) }, touchedFiles: id => tracker.touchedFiles(id) });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'coord', capabilities: grants });
  const workerDel = await runtime.spawn(root.id, { name: 'worker-del', model: 'm', instructions: 'del', capabilities: [{ name: 'shell', delegable: false }], start: 'standby' });
  const workerPeer = await runtime.spawn(root.id, { name: 'worker-peer', model: 'm', instructions: 'peer', capabilities: [{ name: 'write', delegable: false }], start: 'standby' });

  const callAs = (minionId: string, name: string, args: Record<string, unknown>) =>
    capabilities.find(c => c.name === name)!.execute(args, { minionId, workspace: dir, signal: new AbortController().signal, runtime, emit: () => {} });

  const { id: s0 } = await callAs(root.id, 'snapshot', { label: 'before-delete' }) as { id: string };

  // workerDel never calls read/write on untouched-then-deleted.txt; simulate direct deletion + recordDelete (and peer edit)
  const deletedFullPath = join(dir, 'untouched-then-deleted.txt');
  await rm(deletedFullPath);
  tracker.recordDelete(deletedFullPath, 'untouched-then-deleted.txt', workerDel.id);
  await callAs(workerPeer.id, 'write', { path: 'peer-kept.txt', content: 'peer-v1\n' });

  assert.deepEqual(tracker.touchedFiles(workerDel.id), ['untouched-then-deleted.txt']);
  await assert.rejects(readFile(deletedFullPath, 'utf8'), /ENOENT/);

  const res = await callAs(root.id, 'restore', {
    snapshotId: s0,
    targetId: workerDel.id,
    scope: 'target',
    lesson: 'Do not delete untouched-then-deleted.txt',
  }) as { restored: boolean; restoredPaths?: string[] };

  assert.equal(res.restored, true);
  assert.deepEqual(res.restoredPaths, ['untouched-then-deleted.txt']);
  assert.equal(await readFile(deletedFullPath, 'utf8'), 'important-data\n', 'deleted file must be restored back to disk');
  assert.equal(await readFile(join(dir, 'peer-kept.txt'), 'utf8'), 'peer-v1\n', 'teammate file must remain untouched');
});

test('send plus explicit sleep settles waiters, while send alone allows another model step', async () => {
  const capabilities = createOrgCapabilities();
  const grants = capabilities.map(c => ({ name: c.name, delegable: true }));
  let worker1Calls = 0;
  let worker2Calls = 0;
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: root')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{
              id: 'sp',
              name: 'hire',
              arguments: JSON.stringify({
                stepBack: true,
                members: [
                  { name: 'w1', model: 'm', instructions: 'send to verifier', capabilities: ['send', 'sleep'] },
                  { name: 'w2', model: 'm', instructions: 'send then continue before sleeping', capabilities: ['send', 'sleep'] },
                  { name: 'verifier', model: 'm', instructions: 'deliver', waitFor: ['w1', 'w2'], contacts: ['user'], capabilities: ['send', 'sleep'] },
                ],
              }),
            }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (sys.includes('Current actor: w1')) {
        worker1Calls++;
        await new Promise(resolve => setTimeout(resolve, 20));
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 's1', name: 'send', arguments: JSON.stringify({ to: 'verifier', content: 'w1 done' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      if (sys.includes('Current actor: w2')) {
        worker2Calls++;
        if (worker2Calls === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{ id: 's2', name: 'send', arguments: JSON.stringify({ to: 'verifier', content: 'w2 done' }) }],
            },
            usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
          };
        }
        return { message: { role: 'assistant', content: 'w2 extra step ok', toolCalls: [{ id: 'sleep-w2', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
      }
      if (sys.includes('Current actor: verifier')) {
        assert.equal(worker2Calls, 2, 'verifier must wait for explicit sleep after the extra step');
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'all settled' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      throw new Error(`Unexpected actor: ${sys.slice(0, 80)}`);
    },
  };
  const runtime = new Runtime({ workspace: process.cwd(), capabilities, runner: fixtureRunner(adapter) });
  await runtime.start({ name: 'root', model: 'm', instructions: 'coord', capabilities: grants });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(worker1Calls, 1, 'send plus sleep ends w1 in one request');
  assert.equal(worker2Calls, 2, 'send alone must allow w2 to continue');
});
