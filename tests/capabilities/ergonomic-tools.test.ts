import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CapabilityRegistry } from '../../src/core/capability/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../../src/capabilities/workspace/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createSkillCapability } from '../../src/capabilities/skills/index.js';
import { LlmRunner, buildSystemPrompt } from '../../src/runners/llm-loop/index.js';
import type { CapabilityContext, ModelAdapter, ModelRequest, ModelResponse, Runner, RunnerContext, RunnerResult } from '../../src/core/types/index.js';

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-ergo-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const ctx = (workspace: string): CapabilityContext => ({
  workspace,
  signal: new AbortController().signal,
  minionId: 'fixture',
  runtime: {} as any,
  emit: () => {},
});

test('built-in capabilities expose short dotless names and normalize legacy aliases', () => {
  const caps = [
    ...createWorkspaceCapabilities(),
    ...createOrgCapabilities(),
    createDiscoveryCapability(),
    createSkillCapability(() => []),
  ];
  const names = new Set(caps.map(c => c.name));
  for (const expected of [
    'read', 'write', 'edit', 'ls', 'search', 'shell',
    'members', 'hire', 'configure', 'retire', 'send', 'sleep', 'wait',
    'activate_tools', 'skill',
  ]) {
    assert.ok(names.has(expected), `expected canonical capability ${expected}`);
    assert.ok(!expected.includes('.'), `canonical name ${expected} must not contain dots`);
  }

  const registry = new CapabilityRegistry(caps);
  const org = createOrgCapabilities();
  assert.deepEqual(org.map(c => c.name), ['members', 'hire', 'configure', 'retire', 'send', 'sleep', 'wait']);
  const params = Object.fromEntries(org.map(c => [c.name, c.parameters]));
  assert.deepEqual(Object.keys(params.members!.properties as object), ['member']);
  assert.deepEqual(Object.keys(params.wait!.properties as object), ['members', 'mode']);
  assert.deepEqual(Object.keys(params.configure!.properties as object), ['member', 'patch']);
  assert.deepEqual(params.configure!.required, ['member', 'patch']);
  assert.deepEqual(Object.keys(params.retire!.properties as object), ['member', 'recursive']);
  assert.deepEqual(params.retire!.required, ['member']);
  assert.deepEqual(params.hire!.required, ['members']);
  const hire = params.hire!.properties as Record<string, any>;
  assert.deepEqual(Object.keys(hire), ['members', 'brief', 'sharedCapabilities', 'seedFiles', 'linkPeers', 'stepBack']);
  assert.equal(hire.members.minItems, 1);
  assert.deepEqual(hire.members.items.required, ['name', 'instructions', 'model']);
  assert.deepEqual(Object.keys(hire.members.items.properties).sort(), [
    'capabilities', 'contacts', 'initialMessage', 'instructions', 'manager', 'model', 'name', 'seedFiles', 'start', 'waitFor', 'waitMode', 'writablePaths',
  ]);
  const expanded = registry.expandGrants([
    { name: 'workspace.read', delegable: true },
    { name: 'workspace__edit', delegable: false },
    { name: 'org.hire', delegable: true },
    { name: 'org__send', delegable: true },
    { name: 'skill.load', delegable: false },
    { name: 'cap.activate', delegable: false },
  ]);
  assert.deepEqual(expanded.map(g => g.name), ['read', 'edit', 'hire', 'send', 'skill', 'activate_tools']);
  assert.equal(registry.require(expanded, 'org__hire').name, 'hire');
  assert.equal(registry.require(expanded, 'workspace.read').name, 'read');
  assert.equal(registry.require(expanded, 'org.send').name, 'send');
  assert.throws(() => registry.validate([{ name: 'bogus_tool', delegable: false }]), /Known:.*read.*send/);
  // Model-facing definitions cannot turn an ordinary action into a default grant.
  const read = [{ name: 'read', delegable: false }];
  Object.assign(registry.definitions(read)[0]!, { builtinSleep: true });
  assert.throws(() => registry.assertDelegable([], read), /not delegable.*read/);
});

test('edit performs safe fuzzy fallback (quotes/dashes/trailing spaces) while preserving untouched lines and CRLF', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const edit = tools.find(c => c.name === 'edit')!;
  const file = join(dir, 'plan.md');
  const original = [
    'Keep “untouched” — line 1   ',
    'Budget: 35,200 — total (2027–2028)   ',
    'Keep “untouched” — line 3',
  ].join('\r\n') + '\r\n';
  await writeFile(file, original, 'utf8');

  // Model passes ASCII hyphens and no trailing spaces: fuzzy fallback matches line 2 cleanly.
  const res = await edit.execute({
    path: 'plan.md',
    oldText: 'Budget: 35,200 - total (2027-2028)',
    newText: 'Budget: 34,712 — total (2027–2028)',
  }, ctx(dir)) as { edited: boolean; replacements: number };
  assert.equal(res.edited, true);
  assert.equal(res.replacements, 1);

  const updated = await readFile(file, 'utf8');
  assert.equal(
    updated,
    [
      'Keep “untouched” — line 1   ',
      'Budget: 34,712 — total (2027–2028)',
      'Keep “untouched” — line 3',
    ].join('\r\n') + '\r\n',
  );
});

test('edit coerces stringified/single-object edits and gives actionable diagnostics on mismatch', async t => {
  const dir = await fixture(t);
  const tools = createWorkspaceCapabilities();
  const edit = tools.find(c => c.name === 'edit')!;
  const file = join(dir, 'doc.md');
  await writeFile(file, 'alpha line\nbeta budget 35200\ngamma line\n', 'utf8');

  // Coerce stringified JSON edits array
  await edit.execute({
    path: 'doc.md',
    edits: JSON.stringify([{ oldText: 'alpha line', newText: 'ALPHA line' }]),
  }, ctx(dir));
  assert.match(await readFile(file, 'utf8'), /^ALPHA line\n/);

  // Coerce single edit object passed directly to `edits`
  await edit.execute({
    path: 'doc.md',
    edits: { oldText: 'gamma line', newText: 'GAMMA line' } as any,
  }, ctx(dir));
  assert.match(await readFile(file, 'utf8'), /GAMMA line\n$/);

  // Detect pasted "N| " prefixes from read
  await assert.rejects(
    edit.execute({ path: 'doc.md', oldText: '2| beta budget 35200', newText: 'beta budget 34000' }, ctx(dir)),
    /line-number prefixes from read/i,
  );

  // Suggest closest matching line on genuine mismatch
  await assert.rejects(
    edit.execute({ path: 'doc.md', oldText: 'beta budget 99999', newText: 'beta budget 34000' }, ctx(dir)),
    /Closest lines:.*2:/,
  );
});

test('hire gives members built-in sleep and merges sharedCapabilities; send accepts unified "to"', async t => {
  const dir = await fixture(t);
  const tracker = new WorkspaceTracker();
  const capabilities = [...createWorkspaceCapabilities({ tracker }), ...createOrgCapabilities(undefined, { tracker })];
  const seenPrompts: Record<string, string> = {};
  let rootCalls = 0;

  const runner: Runner = {
    async run(context: RunnerContext): Promise<RunnerResult> {
      seenPrompts[context.minion.name] = buildSystemPrompt(context);
      if (context.minion.name === 'orchestrator') {
        rootCalls++;
        if (rootCalls === 1) {
          // Hire one member without `capabilities` and one overriding `send` as delegable
          await context.invoke('hire', {
            sharedCapabilities: ['read', 'send', 'sleep'],
            members: [
              { name: 'reader', model: 'fast', instructions: 'read', start: 'standby' },
              {
                name: 'lead',
                model: 'fast',
                instructions: 'deliver',
                capabilities: [{ name: 'send', delegable: true }],
                contacts: ['user'],
              },
            ],
            stepBack: true,
          });
        }
        return { history: context.history, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, text: 'launched' };
      }
      if (context.minion.name === 'lead') {
        // Test actionable error on unknown minion & unconnected send first
        await assert.rejects(
          context.invoke('send', { to: 'ghost', content: 'hi' }),
          /Unknown minion: ghost.*Live members:.*orchestrator.*reader.*lead/,
        );
        await context.invoke('send', { to: ['reader', 'user'], content: 'All done via unified to!' });
        await context.invoke('sleep', {});
        return { history: context.history, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, text: 'done' };
      }
      await context.invoke('sleep', {});
      return { history: context.history, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, text: 'ok' };
    },
  };

  const runtime = new Runtime({ workspace: dir, runner, capabilities });
  await runtime.start({
    name: 'orchestrator',
    model: 'fast',
    instructions: 'Lead',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'Run',
  });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'All done via unified to!');
  assert.match(seenPrompts.lead!, /The user is the contact "user"\./);

  // Also test hire with NO sharedCapabilities and member omitting capabilities
  const runtime2: Runtime = new Runtime({ workspace: dir, runner: {
    async run(context) {
      if (context.minion.name === 'orchestrator') {
        await context.invoke('hire', {
          members: [{ name: 'thinker', model: 'fast', instructions: 'just think', start: 'standby' }],
        });
        assert.deepEqual(runtime2.get('thinker').capabilities, [{ name: 'sleep', delegable: false }]);
        await context.invoke('send', { to: ['thinker', 'user'], content: 'spawned sleep-only member' });
      }
      await context.invoke('sleep', {});
      return { history: context.history, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, text: 'ok' };
    },
  }, capabilities });
  await runtime2.start({
    name: 'orchestrator',
    model: 'fast',
    instructions: 'Lead',
    capabilities: capabilities.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'Run',
  });
  const res2 = await runtime2.run();
  assert.equal(res2.status, 'completed');
});

test('LlmRunner reports available tool names when model calls an ungranted tool', async t => {
  const dir = await fixture(t);
  let turn = 0;
  let capturedToolError = '';
  const adapter: ModelAdapter = {
    async complete(req: ModelRequest): Promise<ModelResponse> {
      turn++;
      if (turn === 1) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'c1', name: 'workspace_read', arguments: '{"path":"a.txt"}' }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      const toolMsg = req.messages.find(m => m.role === 'tool');
      capturedToolError = toolMsg?.content ?? '';
      return {
        message: { role: 'assistant', content: 'corrected' },
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      };
    },
  };
  // This read-only fixture has no sleep grant. Stop after observing the correction.
  const runner = new LlmRunner(adapter, { maxSteps: 2 });
  const res = await runner.run({
    minion: { id: 'm0', name: 'worker', model: 'fast', instructions: 'do work', capabilities: [{ name: 'read', delegable: false }], status: 'running', history: [] },
    messages: [{ id: 'msg-1', from: 'user', to: 'm0', content: 'read a.txt', timestamp: new Date().toISOString() }],
    history: [],
    capabilities: [{ name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} }, readOnly: true }],
    workspace: dir,
    signal: new AbortController().signal,
    invoke: async () => ({}),
    emit: () => {},
  });
  assert.equal(turn, 2);
  assert.equal(res.yieldReason, 'max_steps');
  assert.equal(res.text, 'corrected');
  assert.match(capturedToolError, /Available tools: read/);
});
