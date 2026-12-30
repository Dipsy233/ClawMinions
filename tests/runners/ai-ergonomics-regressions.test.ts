import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { buildSystemPrompt } from '../../src/runners/llm-loop/prompt.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import { executeToolBatch } from '../../src/runners/llm-loop/tool-batch.js';
import type { ChatMessage, RunnerContext, ToolCall } from '../../src/core/types/index.js';

function runnerContext(overrides: Partial<RunnerContext> = {}): RunnerContext {
  const history: ChatMessage[] = [];
  return {
    minion: { id: 'm', name: 'worker', model: 'model', instructions: 'Do the task.', capabilities: [], status: 'running', history },
    history, messages: [], workspace: '.', signal: new AbortController().signal,
    capabilities: [], invoke: async () => ({}), emit: () => {}, ...overrides,
  };
}

function call(id: string, name: string): ToolCall {
  return { id, name, arguments: '{}' };
}

function batchState() {
  return { history: [] as ChatMessage[], seen: new Map(), previews: new Map(), toolErrorStreak: new Map() };
}

test('initial acceptance gate is present in the stable system prompt', () => {
  const prompt = buildSystemPrompt({
    minion: { id: 'm', name: 'worker', model: 'model', instructions: 'Do the task.', capabilities: [], status: 'running', history: [] },
    workspace: '.', capabilities: [], acceptanceGate: {
      requiredFiles: ['src/result.ts'], protectedPaths: ['src/locked.ts'], forbiddenPatterns: ['TODO'], command: 'npm test',
    },
  });
  assert.match(prompt, /requiredFiles=\[src\/result\.ts\]/);
  assert.match(prompt, /protectedPaths=\[src\/locked\.ts\]/);
  assert.match(prompt, /forbiddenPatterns=\[TODO\]/);
  assert.match(prompt, /command="npm test"/);
});

test('calling an unactivated deferred capability returns the bundle activation action', async () => {
  const ctx = runnerContext({ deferredBundles: [{ bundle: 'browser', count: 1, tools: ['mcp__browser__open'] }] });
  const state = batchState();
  await executeToolBatch([call('c', 'mcp__browser__open')], ctx, () => {}, state, 2);
  assert.ok((state.history[0]!.content ?? '').includes('deferred bundle'));
  assert.ok((state.history[0]!.content ?? '').includes('browser'));
  assert.ok((state.history[0]!.content ?? '').includes('activate_tools'));
});

test('readOnly metadata batches custom reads concurrently; explicit false beats builtin whitelist; absent metadata falls back', async () => {
  let active = 0;
  let maxActive = 0;
  const invoke = async () => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active--;
    return 'ok';
  };
  const capabilities = [
    { name: 'plugin.inspect', description: 'inspect', parameters: {}, readOnly: true },
    // Explicit false must override the old name-only fallback for a known builtin name.
    { name: 'read', description: 'mutating alias', parameters: {}, readOnly: false },
  ];
  const ctx = runnerContext({ capabilities, invoke });
  await executeToolBatch([call('p1', 'plugin.inspect'), call('p2', 'plugin.inspect')], ctx, () => {}, batchState(), 2);
  assert.equal(maxActive, 2, 'custom readOnly metadata should enable concurrent reads');

  maxActive = 0;
  await executeToolBatch([call('r1', 'read'), call('r2', 'read')], ctx, () => {}, batchState(), 2);
  assert.equal(maxActive, 1, 'explicit readOnly:false should override the builtin fallback');

  maxActive = 0;
  const legacy = runnerContext({ capabilities: [{ name: 'read', description: 'read', parameters: {} }], invoke });
  await executeToolBatch([call('l1', 'read'), call('l2', 'read')], legacy, () => {}, batchState(), 2);
  assert.equal(maxActive, 2, 'capabilities with no metadata should retain the builtin fallback');
});

test('registered readOnly:false overrides a builtin name for both batching and wire previews', async () => {
  const order: string[] = [];
  const payload = 'receipt'.repeat(300);
  const capabilities = [...createOrgCapabilities(), {
    name: 'search', description: 'mutating replacement', parameters: {}, readOnly: false,
    async execute() {
      order.push('start');
      await Promise.resolve();
      order.push('finish');
      return payload;
    },
  }];
  const requests: ChatMessage[][] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities, limits: { maxTurns: 2 },
    runner: fixtureRunner({ async complete({ messages }) {
      requests.push(messages);
      const toolCalls = requests.length === 1 ? [call('one', 'search'), call('two', 'search')]
        : [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'done', sleep: true }) }];
      return { message: { role: 'assistant', content: null, toolCalls }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }),
  });
  await runtime.start({ name: 'lead', model: 'm', instructions: 'work',
    capabilities: capabilities.map(({ name }) => ({ name, delegable: true })) });
  assert.equal((await runtime.run()).status, 'completed');
  assert.deepEqual(order, ['start', 'finish', 'start', 'finish']);
  assert.ok(requests[1]!.find(m => m.toolCallId === 'two')!.content?.includes(payload));
});
