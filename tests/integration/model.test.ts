import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MultiProtocolAdapter,
  OpenAIAdapter,
  ModelRequestError,
  SUPPORTED_MODEL_PROTOCOLS,
  normalizeModelProtocol,
  redactSecrets,
  resolveProtocolEndpoint,
} from '../../src/adapters/llm/index.js';
import { FileTelemetry } from '../../src/adapters/telemetry/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { validateModelsMap } from '../../src/config/schema.js';
import { Runtime } from '../../src/core/runtime/index.js';
import { LlmRunner, attachStepContext, buildStepContext, buildSystemPrompt, compactWireHistory, repairJsonArguments } from '../../src/runners/llm-loop/index.js';
import { fixtureRunner } from '../helpers/fixture-runner.js';
import { initialView, reduce } from '../../src/presentation/view/index.js';
import type { Capability, ChatMessage, ModelAdapter, RunnerContext, RuntimeEvent } from '../../src/core/types/index.js';

function context(invoke: RunnerContext['invoke']): RunnerContext {
  return { minion: { id: 'm0', name: 'arbitrary', instructions: 'Be useful', model: 'cheap-custom', capabilities: [], status: 'running', history: [] }, messages: [{ id: 'msg', from: 'user', to: 'm0', content: 'Read file', timestamp: new Date().toISOString() }], history: [], capabilities: [{ name: 'workspace.read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], workspace: process.cwd(), signal: new AbortController().signal, invoke, emit: () => {} };
}

test('real local HTTP OpenAI-compatible tool round trip preserves IDs and alias routing', async t => {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url, authorization: req.headers.authorization, body: JSON.parse(raw) });
    res.setHeader('content-type', 'application/json');
    const message = requests.length === 1 ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-fixed', type: 'function', function: { name: requests[0].body.tools[0].function.name, arguments: '{"path":"notes.md"}' } }] } : { role: 'assistant', content: 'File read.' };
    res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ 'cheap-custom': { model: 'provider-specific-v1', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: 'offline-fixture-key' } });
  const called: unknown[] = [];
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(context(async (name, args) => { called.push({ name, args }); return { content: 'fixture notes' }; }));
  assert.equal(result.text, 'File read.');
  assert.deepEqual(called, [{ name: 'workspace.read', args: { path: 'notes.md' } }]);
  assert.equal(requests.length, 2); assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].body.model, 'provider-specific-v1');
  assert.equal(requests[0].authorization, 'Bearer offline-fixture-key');
  assert.ok(requests[0].body.tools.every((tool: any) => /^[a-zA-Z0-9_-]+$/.test(tool.function.name)), 'provider-safe function names');
  const second = requests[1].body.messages;
  const assistant = second.find((m: any) => m.tool_calls?.length);
  assert.equal(assistant.tool_calls[0].id, 'call-fixed');
  assert.equal(assistant.tool_calls[0].function.name, requests[0].body.tools[0].function.name);
  assert.equal(second.find((m: any) => m.role === 'tool').tool_call_id, 'call-fixed');
  assert.match(second.find((m: any) => m.role === 'tool').content, /fixture notes/);
  assert.equal(result.usage?.totalTokens, 14);
});

test('adapter encapsulates provider thinking and request options behind user-defined model aliases', async t => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json'); res.end(okBody);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({
    planner: {
      model: 'fixture-pro', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false,
      thinkingLevel: 'provider-custom-level', thinkingField: 'vendor_reasoning_level',
      requestOptions: { thinking: { type: 'custom', budget: 4096 }, vendor_flag: true },
    },
    manager: {
      model: 'fixture-flash', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false,
      thinkingLevel: 'light',
    },
    worker: {
      model: 'fixture-flash', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false,
      thinkingLevel: 'none',
    },
    plain: { model: 'fixture-plain', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false },
  });
  await adapter.complete({ model: 'planner', messages: [{ role: 'user', content: 'plan' }], capabilities: [] });
  await adapter.complete({ model: 'manager', messages: [{ role: 'user', content: 'coordinate' }], capabilities: [] });
  await adapter.complete({ model: 'worker', messages: [{ role: 'user', content: 'implement' }], capabilities: [] });
  await adapter.complete({ model: 'plain', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.equal(bodies[0].model, 'fixture-pro');
  assert.equal(bodies[0].vendor_reasoning_level, 'provider-custom-level');
  assert.deepEqual(bodies[0].thinking, { type: 'custom', budget: 4096 });
  assert.equal(bodies[0].vendor_flag, true);
  assert.equal(bodies[1].model, 'fixture-flash');
  assert.equal(bodies[1].reasoning_effort, 'light');
  assert.equal(bodies[2].model, 'fixture-flash');
  assert.equal(bodies[2].reasoning_effort, undefined, 'thinkingLevel:"none" on user alias omits the thinking field');
  assert.equal(bodies[3].reasoning_effort, undefined);
  assert.equal(bodies[3].thinking, undefined);
});
test('runner converts malformed tool arguments and unknown tools into feedback, not crashes', async () => {
  let calls = 0, invoked = 0;
  const adapter = { complete: async () => ({ message: ++calls === 1 ? { role: 'assistant' as const, content: null, toolCalls: [{ id: 'bad-json', name: 'workspace.read', arguments: '{' }, { id: 'bad-tool', name: 'not-granted', arguments: '{}' }] } : { role: 'assistant' as const, content: 'Recovered.' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }) };
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(context(async () => { invoked++; return {}; }));
  assert.equal(result.text, 'Recovered.'); assert.equal(invoked, 0);
  const feedback = result.history?.filter(m => m.role === 'tool');
  assert.equal(feedback?.length, 2); assert.ok(feedback?.every(m => /error|invalid|unknown|not.*(?:available|grant)/i.test(m.content ?? '')));
});

test('adapter rejects unknown aliases and HTTP failure with useful diagnostics', async t => {
  const server = createServer((_req, res) => { res.statusCode = 429; res.end('{"error":{"message":"fixture rate limited"}}'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ rate: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1` } }, { maxRetries: 0 });
  const request = { model: 'rate', messages: [], capabilities: [] };
  await assert.rejects(adapter.complete({ ...request, model: 'absent' }), /alias|unknown|configured/i);
  await assert.rejects(adapter.complete(request), /429.*rate limited.*\[1 attempt\]/is);
});

const okBody = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
async function scripted(t: { after(fn: () => void): void }, handler: (hit: number, res: import('node:http').ServerResponse) => void) {
  let hits = 0;
  const server = createServer(async (req, res) => { for await (const _ of req) { /* drain */ } handler(++hits, res); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, hits: () => hits };
}

test('adapter retries 524 and per-attempt timeouts with observable attempts, then succeeds', async t => {
  const fixture = await scripted(t, (hit, res) => {
    if (hit === 1) { res.statusCode = 524; res.end('origin timeout'); return; }
    if (hit === 2) return; // never answers: the per-attempt timeout must fire
    res.setHeader('content-type', 'application/json'); res.end(okBody);
  });
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', baseUrl: fixture.baseUrl } }, { maxRetries: 2, retryBaseDelayMs: 1, requestTimeoutMs: 200 });
  const retries: unknown[] = [];
  const response = await adapter.complete({ model: 'm', messages: [], capabilities: [], onRetry: info => retries.push(info) });
  assert.equal(response.message.content, 'ok'); assert.equal(response.attempts, 3); assert.ok((response.requestBytes ?? 0) > 0);
  assert.equal(fixture.hits(), 3); assert.equal(retries.length, 2);
  assert.equal((retries[0] as any).status, 524); assert.match((retries[1] as any).error, /timed out/);
});

test('adapter fails fast on credentials, quota, plain 4xx and over-long Retry-After', async t => {
  const cases: Array<[number, string, Record<string, string>, RegExp]> = [
    [401, '{"error":"bad key"}', {}, /401/],
    [429, '{"error":{"code":"insufficient_quota"}}', {}, /insufficient_quota/],
    [400, '{"error":"bad request"}', {}, /400/],
    [503, 'busy', { 'retry-after': '120' }, /asked to wait 120s/],
  ];
  for (const [status, body, headers, pattern] of cases) {
    const fixture = await scripted(t, (_hit, res) => { res.writeHead(status, headers); res.end(body); });
    const adapter = new OpenAIAdapter({ m: { model: 'fixture', baseUrl: fixture.baseUrl } }, { maxRetries: 3, retryBaseDelayMs: 1 });
    await assert.rejects(adapter.complete({ model: 'm', messages: [], capabilities: [] }), pattern);
    assert.equal(fixture.hits(), 1, `HTTP ${status} must not be retried`);
  }
});

test('abort during retry backoff ends the request promptly without further attempts', async t => {
  const fixture = await scripted(t, (_hit, res) => { res.statusCode = 503; res.end('overloaded'); });
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', baseUrl: fixture.baseUrl } }, { maxRetries: 5, retryBaseDelayMs: 10_000, maxRetryDelayMs: 60_000 });
  const controller = new AbortController();
  const started = Date.now();
  const pending = adapter.complete({ model: 'm', messages: [], capabilities: [], signal: controller.signal, onRetry: () => setTimeout(() => controller.abort('stop'), 20) });
  await assert.rejects(pending);
  assert.ok(Date.now() - started < 3000); assert.equal(fixture.hits(), 1);
});

test('preflight reports every alias with a missing credential variable, without network access', () => {
  const variable = `CLAW_PREFLIGHT_${process.pid}`;
  delete process.env[variable];
  const adapter = new OpenAIAdapter({ a: { model: 'x', apiKeyEnv: variable }, b: { model: 'x', apiKey: 'literal', apiKeyEnv: variable }, c: { model: 'x', baseUrl: 'ftp://example.invalid' } });
  const problems = adapter.preflight();
  assert.equal(problems.length, 2);
  assert.match(problems[0]!, new RegExp(`a: environment variable ${variable}`)); assert.match(problems[1]!, /c: .*HTTP/);
});

test('runner returns partial history with an error instead of discarding completed steps', async () => {
  let calls = 0;
  const adapter = { complete: async () => {
    if (++calls === 2) throw new Error('Model HTTP 524 origin timeout [3 attempts]');
    return { message: { role: 'assistant' as const, content: null, toolCalls: [{ id: 'w1', name: 'workspace.read', arguments: '{"path":"a.md"}' }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  } };
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(context(async () => ({ content: 'a' })));
  assert.match(result.error ?? '', /524/);
  assert.deepEqual(result.history?.map(m => m.role), ['user', 'assistant', 'tool'], 'consumed message and finished tool step survive');
  assert.equal(result.usage?.totalTokens, 2);
});

test('runner pauses a wake that only repeats identical calls with unchanged results', async () => {
  let calls = 0;
  const events: string[] = [];
  const adapter = { complete: async () => { calls++; return { message: { role: 'assistant' as const, content: null, toolCalls: [{ id: `r${calls}`, name: 'workspace.read', arguments: calls % 2 ? '{"path":"x.md"}' : '{ "path": "x.md" }' }] }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; } };
  const ctx = context(async () => { throw new Error('Not found: x.md'); });
  ctx.emit = event => { if (event.type === 'runner.yield') events.push(String(event.data?.reason)); };
  const result = await new LlmRunner(adapter, { maxSteps: 5, maxStalledSteps: 2 }).run(ctx);
  assert.equal(calls, 3, 'first call is new; two unchanged repeats pause the wake');
  assert.deepEqual(events, ['stalled']);
  assert.doesNotMatch(result.history?.filter(m => m.role === 'tool')[1]?.content ?? '', /same call and same result/, 'repeat calls are executed without an injected natural-language nudge');
  assert.match(result.history?.at(-1)?.content ?? '', /paused/);

  // A wire-only reference must not suppress execution or lose the last visible copy after folding.
  const large = 'payload'.repeat(1500);
  let invoked = 0;
  const repeatedCtx = context(async () => ++invoked === 3 ? 'changed' : large);
  repeatedCtx.capabilities = [{ ...repeatedCtx.capabilities[0]!, name: 'workspace.search', readOnly: true }];
  const wires: string[][] = [];
  const repeatRunner = new LlmRunner({
    contextWindowTokens: () => 6000,
    complete: async ({ messages }) => {
      wires.push(messages.filter(m => m.role === 'tool').map(m => m.content!));
      const toolCalls = wires.length <= 5 ? [{ name: 'workspace.search', arguments: '{}', id: `s${wires.length}` }] : [];
      return { message: { role: 'assistant', content: 'ok', toolCalls }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    },
  }, { maxSteps: 6 });
  const full = await repeatRunner.run(repeatedCtx);
  assert.equal(invoked, 5);
  assert.match(wires[2]![1]!, /Identical result to s1/);
  assert.equal(wires[3]![2], 'changed');
  assert.match(wires[4]![0]!, /folded/);
  assert.ok(wires[4]![1]!.includes(large));
  assert.ok(full.history!.filter(m => m.role === 'tool')[1]!.content!.includes(large));

  // Budget-sensitive output projection stays stable, keeps both streams and does not change checkpoints.
  for (const [warned, truncated] of [[false, true], [true, false], [true, true]]) {
    const output = { exitCode: 1, stdout: 'head' + large + 'tail', stderr: 'diagnostic', truncated };
    const ctx = context(async () => output);
    ctx.capabilities = [{ ...ctx.capabilities[0]!, name: 'workspace.shell' }];
    ctx.budgetStatus = () => warned ? 'low budget' : undefined;
    const requests: ChatMessage[][] = [];
    const shellResult = await new LlmRunner({ complete: async ({ messages }) => {
      requests.push(messages);
      const toolCalls = requests.length < 3 ? [{ id: `c${requests.length}`, name: 'workspace.shell', arguments: '{}' }] : [];
      return { message: { role: 'assistant', content: 'ok', toolCalls }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }, { maxSteps: 3 }).run(ctx);
    const first = requests[1]!.find(m => m.toolCallId === 'c1')!.content!;
    const secondViewOfFirst = requests[2]!.find(m => m.toolCallId === 'c1')!.content!;
    assert.equal(first.includes(large), !(warned && truncated));
    assert.equal(first.includes('low budget'), warned);
    // Ephemeral [Runtime status] is attached only to the wire tail of each step, never baked into earlier history messages.
    assert.equal(secondViewOfFirst.includes('[Runtime status]'), false);
    assert.equal(first.split('\n\n[Runtime status]')[0], secondViewOfFirst);
    const projected = JSON.parse(secondViewOfFirst);
    assert.equal(projected.exitCode, 1);
    assert.equal(projected.stderr, 'diagnostic');
    assert.ok(projected.stdout.startsWith('head') && projected.stdout.endsWith('tail'));
    assert.ok(shellResult.history!.find(m => m.toolCallId === 'c1')!.content!.includes(large));
    assert.equal(shellResult.history!.find(m => m.toolCallId === 'c1')!.content!.includes('[Runtime status]'), false);
  }
});

test('runner starts no model request once the runtime asks it to yield', async () => {
  let calls = 0;
  const adapter = { complete: async () => { calls++; return { message: { role: 'assistant' as const, content: 'x' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }; } };
  const ctx = context(async () => ({}));
  ctx.yieldRequested = () => 'maxTokens';
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(ctx);
  assert.equal(calls, 0); assert.equal(result.error, undefined); assert.equal(result.history?.length, 1);
});

test('adapter reassembles SSE streamed content, chunked tool calls, usage, and respects stream:false', async t => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw);
    bodies.push(parsed);
    if (!parsed.stream) {
      res.setHeader('content-type', 'application/json');
      res.end(okBody);
      return;
    }
    const toolWire = parsed.tools[0].function.name;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(': keepalive\n\n');
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', reasoning_content: 'thinking...', content: 'Checking ' } }] })}\r\n\r\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'file.', tool_calls: [{ index: 0, id: 'call_sse_1', type: 'function', function: { name: toolWire, arguments: '{"pa' } }] } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"a.md"}' } }] }, finish_reason: 'tool_calls' }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } })}\n\n`);
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const adapter = new OpenAIAdapter({
    streamed: { model: 'fixture', baseUrl },
    plain: { model: 'fixture', baseUrl, stream: false },
  });
  const deltas: Array<{ kind: string; text: string }> = [];
  const streamed = await adapter.complete({
    model: 'streamed',
    onDelta: delta => deltas.push(delta),
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [{ name: 'workspace.read', description: 'read', parameters: { type: 'object' } }],
  });
  assert.equal(bodies[0].stream, true);
  assert.deepEqual(bodies[0].stream_options, { include_usage: true });
  assert.equal(streamed.message.content, 'Checking file.');
  assert.deepEqual(streamed.message.toolCalls, [{ id: 'call_sse_1', name: 'workspace.read', arguments: '{"path":"a.md"}' }]);
  assert.deepEqual(streamed.usage, { inputTokens: 12, outputTokens: 8, totalTokens: 20 });
  assert.equal(deltas.filter(delta => delta.kind === 'tool').map(delta => delta.text).join(''), 'workspace__read{"path":"a.md"}');
  assert.equal(deltas.filter(delta => delta.kind === 'thinking').map(delta => delta.text).join(''), 'thinking...');

  const plain = await adapter.complete({ model: 'plain', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.equal(bodies[1].stream, false);
  assert.equal(bodies[1].stream_options, undefined);
  assert.equal(plain.message.content, 'ok');
});

test('adapter preserves reasoning_content within the current turn and condenses HTML HTTP errors', async t => {
  const bodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    bodies.push(body);
    if (bodies.length === 1) {
      res.setHeader('content-type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', reasoning_content: 'step-by-step ' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'plan', content: 'calling tool', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'ping', arguments: '{}' } }] } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    if (bodies.length === 2) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'done' } }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
      return;
    }
    res.statusCode = 524;
    res.setHeader('content-type', 'text/html');
    res.end('<!DOCTYPE html><html><head><title>gateway | 524: A timeout occurred</title><style>body{color:red}</style></head><body><h1>A timeout occurred</h1></body></html>');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ m: { model: 'deepseek', baseUrl: `http://127.0.0.1:${address.port}/v1` } }, { maxRetries: 0 });
  const first = await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'go' }], capabilities: [{ name: 'ping', description: 'ping', parameters: { type: 'object' } }] });
  assert.equal(first.message.reasoningContent, 'step-by-step plan');

  // Replay: older turn's reasoningContent is omitted; current turn's assistant reasoningContent is included.
  await adapter.complete({
    model: 'm',
    messages: [
      { role: 'user', content: 'old turn' },
      { role: 'assistant', content: 'old reply', reasoningContent: 'stale thought' },
      { role: 'user', content: 'current turn' },
      first.message,
      { role: 'tool', content: '{"ok":true}', toolCallId: 'c1' },
    ],
    capabilities: [{ name: 'ping', description: 'ping', parameters: { type: 'object' } }],
  });
  assert.equal(bodies[1].messages[1].reasoning_content, undefined, 'old turn reasoning must not be re-sent');
  assert.equal(bodies[1].messages[3].reasoning_content, 'step-by-step plan', 'current turn reasoning must be preserved');

  await assert.rejects(
    adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'boom' }], capabilities: [] }),
    (err: unknown) => {
      const msg = String(err);
      assert.match(msg, /524: A timeout occurred/);
      assert.doesNotMatch(msg, /<!DOCTYPE|<style>/i);
      return true;
    },
  );
});

test('compactWireHistory folds bulky old tool outputs only above threshold while preserving recent messages and IDs', () => {
  const big = 'A'.repeat(2000) + 'MIDDLE' + 'Z'.repeat(2000);
  const recentBig = 'R'.repeat(2000);
  const history = [
    { role: 'user' as const, content: 'start' },
    { role: 'assistant' as const, content: null, toolCalls: [{ id: 'old-1', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool' as const, content: big, toolCallId: 'old-1' },
    { role: 'assistant' as const, content: 'mid1' },
    { role: 'assistant' as const, content: 'mid2' },
    { role: 'assistant' as const, content: 'mid3' },
    { role: 'assistant' as const, content: 'mid4' },
    { role: 'assistant' as const, content: null, toolCalls: [{ id: 'new-1', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool' as const, content: recentBig, toolCallId: 'new-1' },
  ];
  assert.equal(compactWireHistory(history, 100_000), history, 'below threshold returns untouched history');
  const folded = compactWireHistory(history, 3_000);
  assert.equal(folded[2]!.toolCallId, 'old-1');
  assert.match(folded[2]!.content!, /earlier tool output folded/);
  assert.ok(folded[2]!.content!.length < 1000);
  assert.equal(folded[8]!.content, recentBig, 'recent tool outputs stay intact');
  assert.equal(history[2]!.content, big, 'original persisted history is not mutated');

  // Verify fixed-stride cutoff keeps prefix byte-identical across consecutive steps instead of sliding every step.
  const longHist: ChatMessage[] = Array.from({ length: 16 }, (_, i) => (
    i % 2 === 0
      ? { role: 'assistant' as const, content: null, toolCalls: [{ id: `c-${i}`, name: 'workspace.read', arguments: '{}' }] }
      : { role: 'tool' as const, content: big, toolCallId: `c-${i - 1}` }
  ));
  const stepA = compactWireHistory(longHist, 3_000);
  const stepB = compactWireHistory([
    ...longHist,
    { role: 'assistant' as const, content: null, toolCalls: [{ id: 'c-16', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool' as const, content: big, toolCallId: 'c-16' },
  ], 3_000);
  assert.deepEqual(stepB.slice(0, 16), stepA, 'prefix across consecutive steps must remain identical to preserve KV cache');

  // Verify bulky assistant toolCalls (workspace.write / workspace.edit / hire) count toward threshold and fold into valid JSON.
  const writeBody = '# Plan\n' + '明细行,'.repeat(4_000);
  const editArgs = JSON.stringify({ path: 'plan.md', oldText: 'X'.repeat(800), newText: 'Y'.repeat(800) });
  const writeHistory: ChatMessage[] = [
    { role: 'user', content: 'draft files' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'w-1', name: 'workspace.write', arguments: JSON.stringify({ path: 'plan.md', content: writeBody }) }] },
    { role: 'tool', content: '{"written":true,"bytes":28007,"lines":2}', toolCallId: 'w-1' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'e-1', name: 'workspace.edit', arguments: editArgs }] },
    { role: 'tool', content: '{"edited":true}', toolCallId: 'e-1' },
    { role: 'assistant', content: null, toolCalls: [{ id: 's-1', name: 'hire', arguments: JSON.stringify({
      members: [{ name: 'worker', model: 'm', instructions: writeBody }], stepBack: true,
    }) }] },
    { role: 'tool', content: '{"steppingBack":true}', toolCallId: 's-1' },
    { role: 'assistant', content: 'step7' },
    { role: 'assistant', content: 'step8' },
    { role: 'assistant', content: 'step9' },
    { role: 'assistant', content: 'step10' },
    { role: 'assistant', content: 'step11' },
    { role: 'assistant', content: 'step12' },
    { role: 'assistant', content: 'step13' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'w-recent', name: 'workspace.write', arguments: JSON.stringify({ path: 'recent.md', content: writeBody }) }] },
    { role: 'tool', content: '{"written":true}', toolCallId: 'w-recent' },
  ];
  assert.equal(compactWireHistory(writeHistory), writeHistory, 'normal ~57k-char coding wakes stay untouched under 200k default threshold');
  const foldedWrites = compactWireHistory(writeHistory, 32_000);
  const foldedWriteParsed = JSON.parse(foldedWrites[1]!.toolCalls![0]!.arguments);
  assert.equal(foldedWriteParsed.path, 'plan.md');
  assert.match(foldedWriteParsed.content, /earlier tool argument folded.*plan\.md/);
  assert.ok(foldedWrites[1]!.toolCalls![0]!.arguments.length < 220);
  const foldedEditParsed = JSON.parse(foldedWrites[3]!.toolCalls![0]!.arguments);
  assert.equal(foldedEditParsed.path, 'plan.md');
  assert.match(foldedEditParsed.newText, /earlier edit argument folded/);
  const foldedHire = JSON.parse(foldedWrites[5]!.toolCalls![0]!.arguments);
  assert.match(foldedHire.members[0].instructions, /folded/);
  assert.equal(foldedHire.stepBack, true);
  assert.equal(JSON.parse(foldedWrites[14]!.toolCalls![0]!.arguments).content, writeBody, 'recent write argument stays intact');
  assert.equal(JSON.parse(writeHistory[1]!.toolCalls![0]!.arguments).content, writeBody, 'persisted write history stays untouched');
});

test('adapter maps dotted tool names to readable wire names and falls back to hash on collision', async t => {
  const sentTools: string[][] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const names = body.tools.map((tool: any) => tool.function.name);
    sentTools.push(names);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: names[0], arguments: '{}' } }] } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false } });
  const normal = await adapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [{ name: 'workspace.read', description: 'read', parameters: { type: 'object' } }],
  });
  assert.deepEqual(sentTools[0], ['workspace__read']);
  assert.equal(normal.message.toolCalls?.[0]?.name, 'workspace.read');

  const collided = await adapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [
      { name: 'workspace.read', description: 'dotted', parameters: { type: 'object' } },
      { name: 'workspace__read', description: 'underscored', parameters: { type: 'object' } },
    ],
  });
  assert.match(sentTools[1]![0]!, /^claw_[a-f0-9]{56}$/);
  assert.equal(sentTools[1]![1], 'workspace__read');
  assert.equal(collided.message.toolCalls?.[0]?.name, 'workspace.read');
});

test('buildSystemPrompt stays static across steps while buildStepContext attaches volatile status at the wire tail', () => {
  const cap = (name: string) => ({ name, description: name, parameters: { type: 'object' } });
  const leaf = buildSystemPrompt({
    minion: { id: 'm2', name: 'leaf', brief: 'Shared Contract v2', instructions: 'Fix module A', model: 'fast', capabilities: [{ name: 'read', delegable: false }, { name: 'send', delegable: false }], status: 'running', history: [] },
    workspace: '/repo',
    capabilities: [cap('read'), cap('edit'), cap('send')],
    availableModels: ['primary', 'fast'],
  });
  const peerLeaf = buildSystemPrompt({
    minion: { id: 'm3', name: 'peer', brief: 'Shared Contract v2', instructions: 'Fix module B', model: 'fast', capabilities: [{ name: 'read', delegable: false }, { name: 'send', delegable: false }], status: 'running', history: [] },
    workspace: '/repo',
    capabilities: [cap('read'), cap('edit'), cap('send')],
    availableModels: ['primary', 'fast'],
  });
  assert.match(leaf, /Fix module A$/);
  assert.equal(
    leaf.split('Current actor:')[0],
    peerLeaf.split('Current actor:')[0],
    'co-workers with identical capabilities and Team brief must share an identical leading system prefix for Step-1 KV caching',
  );
  assert.match(leaf.split('Current actor:')[0]!, /Team brief \(shared mission & contracts\):\nShared Contract v2/);
  assert.match(leaf, /Workspace:/);
  assert.match(leaf, /Only send delivers a message/);
  assert.doesNotMatch(leaf, /\bsleep\b/);
  assert.doesNotMatch(leaf, /Prefer workspace\.read|redundant checks/);
  assert.doesNotMatch(leaf, /You can grant|The user is the contact|Available model aliases:|Live teammates:/);

  const lead = buildSystemPrompt({
    minion: {
      id: 'm1', name: 'domain-lead', instructions: 'Own domain X', model: 'primary',
      capabilities: [{ name: 'hire', delegable: true }, { name: 'wait', delegable: false }, { name: 'send', delegable: false }],
      status: 'running', history: [],
    },
    workspace: '/repo',
    capabilities: [cap('hire'), cap('wait'), cap('send'), cap('snapshot')],
    availableModels: ['primary', 'fast'],
    modelHints: { primary: 'deep reasoning; ~5x cost', fast: 'quick edits; ~1x cost' },
  });
  const deliverer = buildSystemPrompt({
    minion: { id: 'm4', parentId: 'm1', name: 'peer', instructions: 'Finish the task', model: 'fast',
      capabilities: [{ name: 'send', delegable: false }], contacts: ['user'], status: 'running', history: [] },
    workspace: '/repo', capabilities: [cap('send')],
  });
  assert.doesNotMatch(deliverer, /The user is the contact|Contacts: user/);
  assert.doesNotMatch(deliverer, /\bsleep\b|routine reports|plain send/);
  assert.match(deliverer, /Other text stays in your own history/);
  assert.match(lead, /You can grant only capabilities you hold as delegable/);
  assert.doesNotMatch(lead, /spawn|Snapshots:|restore|The user is the contact/);
  const limitedPrompt = (name: string) => buildSystemPrompt({
    minion: { id: 'm5', name: 'member', model: 'm', instructions: 'task', status: 'running', history: [],
      capabilities: [{ name, delegable: false }] },
    workspace: '/repo', capabilities: [cap(name)],
  });
  assert.doesNotMatch(limitedPrompt('configure'), /\bhire\b|stepBack|You can grant/);
  assert.match(limitedPrompt('hire'), /You can grant only capabilities/);
  assert.doesNotMatch(limitedPrompt('hire'), /Every member has/);
  assert.doesNotMatch(limitedPrompt('wait'), /Use wait/);
  assert.match(limitedPrompt('sleep'), /sleep ends your current wake/);
  assert.doesNotMatch(limitedPrompt('sleep'), /\bsend\b|sleep:true|agreed replies|routine report/);
  assert.match(lead, /Delegable capabilities: hire/);
  assert.match(lead, /Available model aliases: primary \(deep reasoning; ~5x cost\), fast \(quick edits; ~1x cost\)/);
  assert.doesNotMatch(lead, /Workspace: keep artifacts|User contact:|Live teammates:|Final step/);

  assert.equal(buildStepContext({ capabilities: [cap('send')] }), undefined, 'step limits must not nag or bias model judgment');
  const stepCtx = buildStepContext(
    {
      capabilities: [cap('hire'), cap('send')], userIsContact: true,
      teamSummary: () => 'root (minion-0): waiting; leaf (m2): running',
    },
  );
  assert.match(stepCtx ?? '', /Live teammates:.*leaf.*\nContacts: user$/);
  assert.doesNotMatch(stepCtx ?? '', /Awaited by:|Final step|send\(yield:true\)/);
  const base = [{ role: 'system' as const, content: lead }, { role: 'user' as const, content: 'go' }];
  const wired = attachStepContext(base, stepCtx);
  assert.equal(wired[0]!.content, lead, 'system message must remain untouched for KV prefix caching');
  assert.match(wired[1]!.content ?? '', /\[Runtime status\]\nLive teammates:/);
  assert.equal(base[1]!.content, 'go', 'persisted message must not be mutated');
});

test('adapter parses cloud cached_tokens, prompt_cache_hit_tokens, cache_write_tokens, split Anthropic cache fields, and choice.usage SSE fallback', async t => {
  const payloads = [
    { choices: [{ message: { role: 'assistant', content: 'a' } }], usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, prompt_tokens_details: { cached_tokens: 80, cache_write_tokens: 10 }, completion_tokens_details: { reasoning_tokens: 25 } } },
    { choices: [{ message: { role: 'assistant', content: 'b' } }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_cache_hit_tokens: 32 } },
    // Anthropic-compatible proxy reporting uncached prompt_tokens alongside cache_read_input_tokens + cache_creation_input_tokens
    { choices: [{ message: { role: 'assistant', content: 'c' } }], usage: { prompt_tokens: 20, completion_tokens: 15, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 } },
    // Provider not reporting any cloud cache fields -> cachedInputTokens stays undefined
    { choices: [{ message: { role: 'assistant', content: 'd' } }], usage: { prompt_tokens: 45, completion_tokens: 5, total_tokens: 50 } },
  ];
  let idx = 0;
  const fixture = await scripted(t, (hit, res) => {
    if (hit === 5) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Moonshot/Kimi-style SSE usage attached on choices[0].usage with top-level cached_tokens
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'kimi' }, finish_reason: 'stop', usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68, cached_tokens: 48 } }] })}\n\n`);
      res.end('data: [DONE]\n\n');
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payloads[idx++]));
  });
  const adapter = new OpenAIAdapter({
    m: { model: 'fixture', baseUrl: fixture.baseUrl, stream: false },
    s: { model: 'fixture', baseUrl: fixture.baseUrl, stream: true },
  });
  const r1 = await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.deepEqual(r1.usage, { inputTokens: 100, outputTokens: 40, totalTokens: 140, cachedInputTokens: 80, cacheWriteInputTokens: 10, reasoningTokens: 25 });
  const r2 = await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.deepEqual(r2.usage, { inputTokens: 50, outputTokens: 10, totalTokens: 60, cachedInputTokens: 32 });
  const r3 = await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.deepEqual(r3.usage, { inputTokens: 250, outputTokens: 15, totalTokens: 265, cachedInputTokens: 200, cacheWriteInputTokens: 30 });
  const r4 = await adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.deepEqual(r4.usage, { inputTokens: 45, outputTokens: 5, totalTokens: 50 });
  assert.equal(r4.usage.cachedInputTokens, undefined);
  const r5 = await adapter.complete({ model: 's', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.deepEqual(r5.usage, { inputTokens: 60, outputTokens: 8, totalTokens: 68, cachedInputTokens: 48 });
});

test('LlmRunner executes contiguous read-only tool batches concurrently with write barriers and preserves order', async () => {
  let step = 0;
  let activeReads = 0;
  let maxConcurrentReads = 0;
  let writeSawActiveReads = false;
  const events: string[] = [];
  const adapter = {
    complete: async () => {
      if (++step === 1) {
        return {
          message: {
            role: 'assistant' as const,
            content: null,
            toolCalls: [
              { id: 'r1', name: 'workspace.read', arguments: '{"path":"a.ts"}' },
              { id: 'r2', name: 'workspace.read', arguments: '{"path":"b.ts"}' },
              { id: 'w1', name: 'workspace.write', arguments: '{"path":"c.ts"}' },
              { id: 'r3', name: 'workspace.read', arguments: '{"path":"c.ts"}' },
            ],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      return { message: { role: 'assistant' as const, content: 'done' }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
    },
  };
  const ctx: RunnerContext = {
    ...context(async (name, args) => {
      const target = String(args.path);
      if (name === 'workspace.read') {
        activeReads++;
        maxConcurrentReads = Math.max(maxConcurrentReads, activeReads);
        events.push(`start:${target}`);
        await new Promise(resolve => setTimeout(resolve, target === 'a.ts' ? 35 : 10));
        events.push(`end:${target}`);
        activeReads--;
        return { path: target };
      }
      if (activeReads > 0) writeSawActiveReads = true;
      events.push(`write:${target}`);
      return { written: target };
    }),
    capabilities: [
      { name: 'workspace.read', description: 'read', parameters: { type: 'object' }, readOnly: true },
      { name: 'workspace.write', description: 'write', parameters: { type: 'object' } },
    ],
  };
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(ctx);
  assert.equal(result.text, 'done');
  assert.equal(maxConcurrentReads, 2, 'r1 and r2 should run concurrently');
  assert.equal(writeSawActiveReads, false, 'mutating call must wait for preceding read batch to finish');
  assert.ok(events.indexOf('write:c.ts') > events.indexOf('end:a.ts'), 'write must occur after r1 completes');
  assert.ok(events.indexOf('start:c.ts') > events.indexOf('write:c.ts'), 'trailing read must occur after write completes');
  const toolIds = result.history?.filter(m => m.role === 'tool').map(m => m.toolCallId);
  assert.deepEqual(toolIds, ['r1', 'r2', 'w1', 'r3'], 'tool results must stay in original call order');
});

test('LlmRunner nudges on repeated tool errors and pauses semantic error loops even when arguments vary', async () => {
  let step = 0;
  const yields: string[] = [];
  const adapter = {
    complete: async () => {
      step++;
      return {
        message: {
          role: 'assistant' as const,
          content: null,
          toolCalls: [{ id: `e${step}`, name: 'workspace.edit', arguments: JSON.stringify({ path: 'a.ts', oldText: `miss-${step}`, newText: 'ok' }) }],
        },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const ctx: RunnerContext = {
    ...context(async () => { throw new Error('oldText not found; read the local range first'); }),
    capabilities: [{ name: 'workspace.edit', description: 'edit', parameters: { type: 'object' } }],
    emit: event => { if (event.type === 'runner.yield') yields.push(String(event.data?.reason)); },
  };
  const result = await new LlmRunner(adapter, { maxSteps: 5, maxStalledSteps: 3, maxConsecutiveErrorSteps: 3 }).run(ctx);
  assert.equal(step, 3, '3 consecutive all-error steps with distinct args must pause via error_loop');
  assert.deepEqual(yields, ['error_loop']);
  const toolReplies = result.history?.filter(m => m.role === 'tool').map(m => m.content ?? '') ?? [];
  assert.doesNotMatch(toolReplies[0]!, /failed 2 times in a row/);
  assert.match(toolReplies[1]!, /workspace\.edit failed 2 times in a row/);
  assert.match(result.history?.at(-1)?.content ?? '', /3 consecutive steps failed every tool call/);
});

test('repairJsonArguments deterministically heals unescaped prose quotes, raw newlines, and trailing commas in tool calls', async () => {
  // Real-world failure pattern from black-box run 008: unescaped ASCII double quotes inside Chinese instructions + trailing comma.
  const broken = '{"members": [{"name": "plan-a", "instructions": "不要编造"已确认""已预订"。\n他说"你好", 然后写完自查。",}], "stepBack": true,}';
  const repaired = repairJsonArguments(broken);
  assert.ok(repaired);
  const parsed = JSON.parse(repaired);
  assert.equal(parsed.stepBack, true);
  assert.equal(parsed.members[0].name, 'plan-a');
  assert.match(parsed.members[0].instructions, /不要编造"已确认""已预订"/);

  // Verify LlmRunner executes repaired tool call in 1 step without wasting an extra model retry turn, while stamping jsonRepaired:true.
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  let steps = 0;
  const adapter = {
    complete: async () => {
      steps++;
      if (steps === 1) {
        return {
          message: { role: 'assistant' as const, content: null, toolCalls: [{ id: 'tc1', name: 'workspace.read', arguments: '{"path": "a"b.md",}' }] },
          usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
        };
      }
      return { message: { role: 'assistant' as const, content: 'ok' }, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
    },
  };
  let seenPath = '';
  const ctx: RunnerContext = {
    ...context(async (_name, args) => { seenPath = String(args.path); return { ok: true }; }),
    emit: ev => events.push({ type: ev.type, data: ev.data as Record<string, unknown> | undefined }),
  };
  const res = await new LlmRunner(adapter, { maxSteps: 2 }).run(ctx);
  assert.equal(res.text, 'ok');
  assert.equal(seenPath, 'a"b.md');
  assert.equal(events.find(e => e.type === 'tool.complete')?.data?.jsonRepaired, true);
});

test('OpenAIAdapter streamIdleTimeoutMs aborts stalled mid-SSE stream and retries cleanly, while buildSystemPrompt gates shell checks on workspace.shell', async t => {
  let attempt = 0;
  const server = createServer((_req, res) => {
    attempt++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"role":"assistant","content":"hel"}}]}\n\n');
    if (attempt === 1) {
      // Simulate silent upstream SSE hang without closing socket!
      return;
    }
    res.write('data: {"choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n');
    res.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const retries: string[] = [];
  const adapter = new OpenAIAdapter(
    { m: { model: 'deepseek', baseUrl: `http://127.0.0.1:${address.port}/v1` } },
    { streamIdleTimeoutMs: 60, requestTimeoutMs: 5000, retryBaseDelayMs: 10, maxRetries: 1 },
  );
  const response = await adapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [],
    onRetry: info => retries.push(info.error),
  });
  assert.equal(response.message.content, 'hello');
  assert.equal(response.attempts, 2);
  assert.equal(retries.length, 1);
  assert.match(retries[0]!, /stream stalled/i);

  // Also verify empty upstream completion (e.g. SSE closes mid-reasoning with neither content nor tool_calls) retries cleanly
  let emptyAttempt = 0;
  const emptyServer = createServer((_req, res) => {
    emptyAttempt++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (emptyAttempt === 1) {
      res.write('data: {"choices":[{"delta":{"role":"assistant","reasoning_content":"thinking..."}}]}\n\n');
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write('data: {"choices":[{"delta":{"role":"assistant","content":"recovered"},"finish_reason":"stop"}],"usage":{"prompt_tokens":4,"completion_tokens":2,"total_tokens":6}}\n\n');
    res.end('data: [DONE]\n\n');
  });
  emptyServer.listen(0, '127.0.0.1'); await once(emptyServer, 'listening');
  t.after(() => { emptyServer.closeAllConnections(); emptyServer.close(); });
  const emptyAddr = emptyServer.address(); assert.ok(emptyAddr && typeof emptyAddr !== 'string');
  const emptyRetries: string[] = [];
  const emptyAdapter = new OpenAIAdapter(
    { m: { model: 'deepseek', baseUrl: `http://127.0.0.1:${emptyAddr.port}/v1` } },
    { retryBaseDelayMs: 10, maxRetries: 1 },
  );
  const recovered = await emptyAdapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [],
    onRetry: info => emptyRetries.push(`${info.kind}:${info.error}`),
  });
  assert.equal(recovered.message.content, 'recovered');
  assert.equal(recovered.attempts, 2);
  assert.equal(emptyRetries.length, 1);
  assert.match(emptyRetries[0]!, /^upstream:.*neither assistant content nor tool calls/i);

  const noShellPrompt = buildSystemPrompt({
    minion: { id: 'm1', name: 'writer', instructions: 'write code', model: 'm', capabilities: [], status: 'running', history: [] },
    workspace: '/ws',
    capabilities: [{ name: 'write', description: 'w', parameters: {} }],
  });
  assert.match(noShellPrompt, /Your text stays in your own history/);
  assert.doesNotMatch(noShellPrompt, /reply concisely without tool calls so your summary flows downstream/);
  assert.doesNotMatch(noShellPrompt, /assigned file changes/);
  assert.doesNotMatch(noShellPrompt, /Use shell for execution/);
});

test('OpenAIAdapter redacts leaked credentials in HTTP/provider errors, supports contentParts multimodal arrays, and preserves finish_reason=length usage for LlmRunner self-healing', async t => {
  const secretKey = 'my-custom-top-secret-key-9988';
  assert.equal(
    redactSecrets(`Auth failed: Bearer ${secretKey}, key=sk-1234567890abcdef, url=https://x.test?api_key=abc123xyz`, secretKey),
    'Auth failed: Bearer [REDACTED], key=[REDACTED], url=https://x.test?api_key=[REDACTED]',
  );

  const wireBodies: any[] = [];
  let hit = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    wireBodies.push(JSON.parse(raw));
    hit++;
    if (hit === 1) {
      res.statusCode = 401;
      res.end(`{"error":{"message":"Invalid key ${secretKey} with Bearer sk-proj-secret123456789"}}`);
      return;
    }
    if (hit === 2) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'half output' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 },
      }));
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: [{ type: 'text', text: 'Chunked ' }, { type: 'text', text: 'recovery ok.' }] }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter(
    { m: { model: 'vision-v1', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: secretKey, stream: false } },
    { maxRetries: 0 },
  );

  // 1. Secret redaction in live HTTP error
  await assert.rejects(
    adapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hi' }], capabilities: [] }),
    (err: unknown) => {
      assert.ok(err instanceof ModelRequestError);
      assert.doesNotMatch(err.message, new RegExp(secretKey));
      assert.doesNotMatch(err.message, /sk-proj-secret/);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );

  // 2. Truncated output (finish_reason=length) records usage on model.error AND self-heals on next step in LlmRunner,
  // while multimodal contentParts serialize cleanly on the wire and structured assistant content arrays decode cleanly!
  const emitted: Array<{ type: string; usage?: { totalTokens: number } }> = [];
  const baseCtx = context(async () => ({}));
  const runnerCtx: RunnerContext = {
    ...baseCtx,
    minion: { ...baseCtx.minion, model: 'm' },
    messages: [],
    history: [{
      role: 'user',
      content: 'Inspect screenshot',
      contentParts: [
        { type: 'text', text: 'Inspect screenshot' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
      ],
    }],
    teamSummary: () => 'minion-1 "helper" (idle)',
    emit: ev => emitted.push({ type: ev.type, usage: ev.usage }),
  };
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(runnerCtx);
  assert.equal(result.error, undefined, 'single finish_reason=length step should self-heal on next step');
  assert.equal(result.text, 'Chunked recovery ok.');
  assert.equal(result.usage?.totalTokens, 260, '200 truncated tokens + 60 recovery tokens must both be accounted');
  assert.equal(emitted.find(e => e.type === 'model.error')?.usage?.totalTokens, 200);
  assert.equal(Array.isArray(wireBodies[1].messages[1].content), true, 'contentParts sent as structured array on wire');
  assert.equal(wireBodies[1].messages[1].content[1].image_url.detail, 'low');
  assert.match(wireBodies[1].messages[1].content[2].text, /\[Runtime status\]/);
});

test('LlmRunner emits tool.start before tool execution and OpenAIAdapter classifies ModelErrorKind on model.retry and model.error', async t => {
  // Part 1: Verify tool.start fires strictly BEFORE invoke() resolves and carries name, toolCallId, arguments, target
  const sequence: string[] = [];
  const toolEvents: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const toolAdapter: ModelAdapter = {
    async complete(req) {
      if (!req.messages.some(m => m.role === 'tool')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'tc-read-1', name: 'workspace.read', arguments: JSON.stringify({ path: 'src/core/index.ts', startLine: 10, endLine: 25 }) }],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return { message: { role: 'assistant', content: 'inspected' }, usage: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } };
    },
  };
  const readCap: Capability = {
    name: 'workspace.read',
    description: 'Read file',
    readOnly: true,
    parameters: { type: 'object', properties: {} },
    execute: async () => 'lines',
  };
  const baseCtx = context(async () => {
    sequence.push('invoke');
    await new Promise(resolve => setTimeout(resolve, 10));
    return 'lines 10-25';
  }, [readCap]);
  const res1 = await new LlmRunner(toolAdapter, { maxSteps: 2 }).run({
    ...baseCtx,
    emit: ev => {
      if (ev.type.startsWith('tool.')) {
        sequence.push(ev.type);
        toolEvents.push({ type: ev.type, data: ev.data as Record<string, unknown> | undefined });
      }
    },
  });
  assert.equal(res1.text, 'inspected');
  assert.deepEqual(sequence, ['tool.start', 'invoke', 'tool.complete']);
  assert.equal(toolEvents[0]?.data?.name, 'workspace.read');
  assert.equal(toolEvents[0]?.data?.toolCallId, 'tc-read-1');
  assert.equal(toolEvents[0]?.data?.target, 'src/core/index.ts:10-25');
  assert.equal(toolEvents[1]?.data?.target, 'src/core/index.ts:10-25');

  // Part 2: Verify ModelErrorKind classification across 429 rate_limit, 502 upstream, 401 auth, and 402 quota
  const statuses = [429, 502, 402, 401];
  let idx = 0;
  const server = createServer((_req, res) => {
    const code = statuses[idx++] ?? 500;
    res.statusCode = code;
    res.setHeader('content-type', 'application/json');
    const body = code === 402 ? { error: { code: 'insufficient_quota', message: 'Billing quota exceeded' } } : { error: { message: `status ${code}` } };
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const httpAdapter = new OpenAIAdapter(
    { m: { model: 'fixture', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false } },
    { maxRetries: 2, retryBaseDelayMs: 5, maxRetryDelayMs: 10 },
  );
  const retryKinds: Array<{ kind?: string; status?: number }> = [];
  const errorEvents: Array<{ kind?: string; status?: number }> = [];
  const runOnce = async () => new LlmRunner(httpAdapter, { maxSteps: 1 }).run({
    ...context(async () => ({})),
    minion: { ...baseCtx.minion, model: 'm' },
    emit: ev => {
      if (ev.type === 'model.retry') retryKinds.push({ kind: ev.data?.kind as string | undefined, status: ev.data?.status as number | undefined });
      if (ev.type === 'model.error') errorEvents.push({ kind: ev.data?.kind as string | undefined, status: ev.data?.status as number | undefined });
    },
  });

  // First run hits 429 (retry #1: rate_limit) -> 502 (retry #2: upstream) -> 402 (fails fast: quota)
  const rQuota = await runOnce();
  assert.ok(rQuota.error);
  assert.deepEqual(retryKinds, [
    { kind: 'rate_limit', status: 429 },
    { kind: 'upstream', status: 502 },
  ]);
  assert.deepEqual(errorEvents[0], { kind: 'quota', status: 402 });

  // Second run hits 401 (fails fast without retry: auth)
  const rAuth = await runOnce();
  assert.ok(rAuth.error);
  assert.equal(retryKinds.length, 2, '401 auth error must not retry');
  assert.deepEqual(errorEvents[1], { kind: 'auth', status: 401 });
});

test('normalizeModelProtocol, resolveProtocolEndpoint, validateModelsMap, and preflight validate all supported protocols', () => {
  assert.equal(MultiProtocolAdapter, OpenAIAdapter);
  assert.deepEqual(SUPPORTED_MODEL_PROTOCOLS, ['openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini']);

  assert.equal(normalizeModelProtocol(undefined), 'openai-chat');
  assert.equal(normalizeModelProtocol('openaichat'), 'openai-chat');
  assert.equal(normalizeModelProtocol('openai-completions'), 'openai-chat');
  assert.equal(normalizeModelProtocol('openairesponses'), 'openai-responses');
  assert.equal(normalizeModelProtocol('openai-responses'), 'openai-responses');
  assert.equal(normalizeModelProtocol('responses'), 'openai-responses');
  assert.equal(normalizeModelProtocol('anthropicmessages'), 'anthropic-messages');
  assert.equal(normalizeModelProtocol('anthropic-messages'), 'anthropic-messages');
  assert.equal(normalizeModelProtocol('anthropic'), 'anthropic-messages');
  assert.equal(normalizeModelProtocol('googlegemini'), 'google-gemini');
  assert.equal(normalizeModelProtocol('google-generative-ai'), 'google-gemini');
  assert.equal(normalizeModelProtocol('gemini'), 'google-gemini');
  assert.throws(() => normalizeModelProtocol('soap-xml'), /Unsupported model protocol "soap-xml"/);

  assert.equal(resolveProtocolEndpoint('openai-chat', undefined).href, 'https://api.openai.com/v1/chat/completions');
  assert.equal(resolveProtocolEndpoint('openai-responses', undefined).href, 'https://api.openai.com/v1/responses');
  assert.equal(resolveProtocolEndpoint('openai-responses', 'https://api.openai.com').href, 'https://api.openai.com/v1/responses');
  assert.equal(resolveProtocolEndpoint('anthropic-messages', undefined).href, 'https://api.anthropic.com/v1/messages');
  assert.equal(resolveProtocolEndpoint('anthropic-messages', 'https://api.anthropic.com').href, 'https://api.anthropic.com/v1/messages');
  assert.equal(resolveProtocolEndpoint('anthropic-messages', 'https://open.bigmodel.cn/api/anthropic').href, 'https://open.bigmodel.cn/api/anthropic/v1/messages');
  assert.equal(resolveProtocolEndpoint('anthropic-messages', 'https://open.bigmodel.cn/api/anthropic/v1').href, 'https://open.bigmodel.cn/api/anthropic/v1/messages');
  assert.equal(
    resolveProtocolEndpoint('google-gemini', undefined, 'models/gemini-2.5-pro', true).href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse',
  );
  assert.equal(
    resolveProtocolEndpoint('google-gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.5-flash', false).href,
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  );

  validateModelsMap({
    a: { model: 'gpt-4.1', protocol: 'openaichat', maxTokens: 4096 },
    b: { model: 'gpt-5', protocol: 'openairesponses' },
    c: { model: 'claude-sonnet-4-5', protocol: 'anthropicmessages', maxTokens: 8192 },
    d: { model: 'gemini-2.5-pro', protocol: 'gemini' },
  }, 'a');
  assert.throws(() => validateModelsMap({ bad: { model: 'x', protocol: 'unknown-proto' } }), /Unsupported model protocol/);
  assert.throws(() => validateModelsMap({ bad: { model: 'x', maxTokens: 0 } }), /maxTokens must be a positive integer/);

  const preflightProblems = new OpenAIAdapter({
    badProto: { model: 'x', protocol: 'not-a-proto' },
    okAnthropic: { model: 'claude-sonnet-4-5', protocol: 'anthropicmessages', apiKey: 'sk-ant-test' },
  }).preflight();
  assert.equal(preflightProblems.length, 1);
  assert.match(preflightProblems[0]!, /badProto: Unsupported model protocol/);
});

test('openai-responses protocol supports SSE streaming, flat tools, reasoning replay, cloud cached_tokens, and incomplete max_output_tokens self-healing', async t => {
  const requests: Array<{ path?: string; auth?: string; body: any }> = [];
  let hit = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    hit++;
    if (hit === 1) {
      const toolName = body.tools[0].name;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { id: 'resp_1', status: 'in_progress' } })}\n\n`);
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [] } })}\n\n`);
      res.write(`event: response.reasoning_summary_text.delta\ndata: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Inspecting notes ' })}\n\n`);
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'Inspecting notes' }], encrypted_content: 'enc_blob_1' } })}\n\n`);
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'call_resp_1', name: toolName, arguments: '' } })}\n\n`);
      res.write(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":' })}\n\n`);
      res.write(`event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '"spec.md"}' })}\n\n`);
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'call_resp_1', name: toolName, arguments: '{"path":"spec.md"}' } })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          id: 'resp_1',
          status: 'completed',
          output: [],
          usage: {
            input_tokens: 200,
            input_tokens_details: { cached_tokens: 128 },
            output_tokens: 45,
            output_tokens_details: { reasoning_tokens: 20 },
            total_tokens: 245,
          },
        },
      })}\n\n`);
      res.end();
      return;
    }
    if (hit === 2) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'resp_2',
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'truncated...' }] }],
        usage: { input_tokens: 220, input_tokens_details: { cached_tokens: 192 }, output_tokens: 100, total_tokens: 320 },
      }));
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'resp_3',
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Responses done.' }] }],
      usage: { input_tokens: 250, input_tokens_details: { cached_tokens: 192 }, output_tokens: 15, total_tokens: 265 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');

  const adapter = new OpenAIAdapter({
    resp: {
      model: 'gpt-5-mini',
      protocol: 'openairesponses',
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      apiKey: 'resp-key-1234',
      thinkingLevel: 'high',
      maxTokens: 2048,
    },
  });
  const streamedTools: string[] = [];
  const base = context(async (_name, args) => ({ ok: true, read: args.path }));
  base.emit = event => { if (event.type === 'model.delta' && event.data?.kind === 'tool') streamedTools.push(String(event.data.delta)); };
  const result = await new LlmRunner(adapter, { maxSteps: 3 }).run({
    ...base,
    minion: { ...base.minion, model: 'resp' },
    messages: [],
    history: [{
      role: 'user',
      content: 'Check spec and screenshot',
      contentParts: [
        { type: 'text', text: 'Check spec and screenshot' },
        { type: 'image_url', image_url: { url: 'https://example.test/screen.png', detail: 'high' } },
      ],
    }],
  });

  assert.equal(result.error, undefined);
  assert.equal(result.text, 'Responses done.');
  assert.equal(streamedTools.join(''), 'workspace__read{"path":"spec.md"}', 'final item snapshots must not duplicate streamed tool arguments');
  assert.equal(requests.length, 3);
  assert.equal(requests[0]!.path, '/v1/responses');
  assert.equal(requests[0]!.auth, 'Bearer resp-key-1234');
  assert.equal(requests[0]!.body.store, false);
  assert.equal(requests[0]!.body.max_output_tokens, 2048);
  assert.deepEqual(requests[0]!.body.reasoning, { effort: 'high', summary: 'auto' });
  assert.equal(requests[0]!.body.tools[0].name, 'workspace__read');
  assert.equal(requests[0]!.body.tools[0].function, undefined, 'Responses API uses flat tool definitions');
  assert.equal(requests[0]!.body.tools[0].strict, false, 'Responses API explicitly sets strict:false for non-strict optional schemas');
  assert.equal(requests[0]!.body.input[1].content[1].type, 'input_image');

  // Step 2 replays encrypted reasoning + function_call + function_call_output within active turn
  const step2Input = requests[1]!.body.input as any[];
  assert.ok(step2Input.some(i => i.type === 'reasoning' && i.encrypted_content === 'enc_blob_1'));
  assert.ok(step2Input.some(i => i.type === 'function_call' && i.call_id === 'call_resp_1' && i.name === 'workspace__read'));
  assert.ok(step2Input.some(i => i.type === 'function_call_output' && i.call_id === 'call_resp_1' && /spec\.md/.test(i.output)));

  // Usage sums all 3 calls (245 + 320 truncated + 265 recovery = 830 total, 512 cached, 20 reasoning)
  assert.equal(result.usage?.totalTokens, 830);
  assert.equal(result.usage?.cachedInputTokens, 512);
  assert.equal(result.usage?.reasoningTokens, 20);
});

test('anthropic-messages protocol handles event/data SSE, x-api-key, cache_control, signed thinking replay, merged tool_result blocks, and max_tokens truncation', async t => {
  const requests: Array<{ path?: string; headers: Record<string, string | string[] | undefined>; body: any }> = [];
  let hit = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({
      path: req.url,
      headers: {
        xApiKey: req.headers['x-api-key'],
        anthropicVersion: req.headers['anthropic-version'],
        authorization: req.headers.authorization,
      },
      body: JSON.parse(raw),
    });
    hit++;
    if (hit === 1) {
      const readWire = requests[0]!.body.tools[0].name;
      const listWire = requests[0]!.body.tools[1].name;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          content: [],
          usage: { input_tokens: 80, cache_read_input_tokens: 400, cache_creation_input_tokens: 120, output_tokens: 1 },
        },
      })}\n\n`);
      res.write(`event: ping\ndata: {"type":"ping"}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Read both first.' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_anth_99' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`);
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_read', name: readWire, input: {} } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } })}\n\n`);
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"readme.md"}' } })}\n\n`);
      res.write(`event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n`);
      // Zero-argument tool_use with empty partial_json
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_list', name: listWire, input: {} } })}\n\n`);
      res.write(`event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n`);
      res.write(`event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'tool_use' },
        usage: { output_tokens: 35, output_tokens_details: { thinking_tokens: 12 } },
      })}\n\n`);
      res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
      res.end();
      return;
    }
    if (hit === 2) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        stop_reason: 'max_tokens',
        content: [{ type: 'text', text: 'cut off' }],
        usage: { input_tokens: 100, cache_read_input_tokens: 500, output_tokens: 50 },
      }));
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'msg_3',
      type: 'message',
      role: 'assistant',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: 'Anthropic complete.' }],
      usage: { input_tokens: 110, cache_read_input_tokens: 500, output_tokens: 20 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');

  const adapter = new OpenAIAdapter({
    claude: {
      model: 'claude-sonnet-4-5',
      protocol: 'anthropicmessages',
      // Verify custom gateway base without /v1 appends /v1/messages cleanly
      baseUrl: `http://127.0.0.1:${addr.port}/api/anthropic`,
      apiKey: 'sk-ant-api03-fixture1234',
      thinkingLevel: 'medium',
      maxTokens: 2048,
    },
  });
  const streamedTools: string[] = [];
  const executed: string[] = [];
  const base = context(async (name, args) => {
    executed.push(`${name}:${JSON.stringify(args)}`);
    return { ok: true, name };
  });
  base.emit = event => { if (event.type === 'model.delta' && event.data?.kind === 'tool') streamedTools.push(String(event.data.delta)); };
  const result = await new LlmRunner(adapter, { maxSteps: 3 }).run({
    ...base,
    minion: { ...base.minion, model: 'claude' },
    capabilities: [
      { name: 'workspace.read', description: 'read', readOnly: true, parameters: { type: 'object', properties: { path: { type: 'string' } } } },
      { name: 'workspace.list', description: 'list', readOnly: true, parameters: { type: 'object', properties: {} } },
    ],
    messages: [],
    history: [{
      role: 'user',
      content: 'Analyze image and repo',
      contentParts: [
        { type: 'text', text: 'Analyze image and repo' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
      ],
    }],
  });

  assert.equal(result.error, undefined);
  assert.equal(result.text, 'Anthropic complete.');
  assert.equal(streamedTools.join(''), 'workspace__read{"path":"readme.md"}workspace__list');
  assert.deepEqual(executed, ['workspace.read:{"path":"readme.md"}', 'workspace.list:{}']);
  assert.equal(requests[0]!.path, '/api/anthropic/v1/messages');
  assert.equal(requests[0]!.headers.xApiKey, 'sk-ant-api03-fixture1234');
  assert.equal(requests[0]!.headers.anthropicVersion, '2023-06-01');
  assert.equal(requests[0]!.headers.authorization, undefined);
  // maxTokens (2048) <= medium budget (4096) auto-bumps max_tokens above budget_tokens
  assert.deepEqual(requests[0]!.body.thinking, { type: 'enabled', budget_tokens: 4096 });
  assert.equal(requests[0]!.body.max_tokens, 8192);
  // Automatic cloud prompt caching breakpoints on system, last tool, and last user block
  assert.deepEqual(requests[0]!.body.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(requests[0]!.body.tools.at(-1).cache_control, { type: 'ephemeral' });
  assert.equal(requests[0]!.body.messages[0].content[1].type, 'image');
  assert.equal(requests[0]!.body.messages[0].content[1].source.media_type, 'image/png');
  assert.deepEqual(requests[0]!.body.messages[0].content[1].cache_control, { type: 'ephemeral' });

  // Step 2: assistant replays signed thinking + 2 tool_use blocks; 2 tool outputs merge into ONE user message!
  const step2Msgs = requests[1]!.body.messages as any[];
  assert.deepEqual(step2Msgs.map(m => m.role), ['user', 'assistant', 'user']);
  assert.equal(step2Msgs[1].content[0].type, 'thinking');
  assert.equal(step2Msgs[1].content[0].signature, 'sig_anth_99');
  assert.equal(step2Msgs[2].content.length, 2, 'consecutive tool results must merge into one Anthropic user message');
  assert.equal(step2Msgs[2].content[0].type, 'tool_result');
  assert.equal(step2Msgs[2].content[1].type, 'tool_result');

  // Anthropic inputTokens = uncached + cache_read + cache_creation:
  // Hit 1: (80+400+120)=600 in + 35 out = 635; Hit 2 (truncated): (100+500)=600 in + 50 out = 650; Hit 3: (110+500)=610 in + 20 out = 630
  assert.equal(result.usage?.inputTokens, 1810);
  assert.equal(result.usage?.cachedInputTokens, 1400);
  assert.equal(result.usage?.cacheWriteInputTokens, 120);
  assert.equal(result.usage?.outputTokens, 105);
  assert.equal(result.usage?.reasoningTokens, 12);
  assert.equal(result.usage?.totalTokens, 1915);
});

test('google-gemini protocol streams SSE chunks, strips $schema, preserves thoughtSignature across tool turns, and parses usageMetadata', async t => {
  const requests: Array<{ path?: string; apiKeyHeader?: string | string[]; body: any }> = [];
  let hit = 0;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    requests.push({
      path: req.url,
      apiKeyHeader: req.headers['x-goog-api-key'],
      body: JSON.parse(raw),
    });
    hit++;
    if (hit === 1) {
      const fnName = requests[0]!.body.tools[0].functionDeclarations[0].name;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write(`data: ${JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Need to inspect file.', thought: true, thoughtSignature: 'c2lnX3Rob3VnaHQ=' }] } }],
      })}\r\n\r\n`);
      res.write(`data: ${JSON.stringify({
        candidates: [{
          content: {
            role: 'model',
            parts: [{ functionCall: { id: 'gem_tc_1', name: fnName, args: { path: 'index.ts' } }, thoughtSignature: 'c2lnX2NhbGw=' }],
          },
          finishReason: 'STOP',
        }],
        usageMetadata: {
          promptTokenCount: 300,
          cachedContentTokenCount: 200,
          candidatesTokenCount: 18,
          thoughtsTokenCount: 12,
          totalTokenCount: 330,
        },
      })}\r\n\r\n`);
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini verified.' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 340, cachedContentTokenCount: 280, candidatesTokenCount: 10, totalTokenCount: 350 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');

  const adapter = new OpenAIAdapter({
    gem: {
      model: 'gemini-3-flash-preview',
      protocol: 'google-gemini',
      baseUrl: `http://127.0.0.1:${addr.port}/v1beta`,
      apiKey: 'AIzaSyFixtureKey1234567890',
      thinkingLevel: 'high',
      maxTokens: 4096,
    },
  });
  const streamedTools: string[] = [];
  const base = context(async (_name, args) => ({ content: `loaded ${String(args.path)}` }));
  base.emit = event => { if (event.type === 'model.delta' && event.data?.kind === 'tool') streamedTools.push(String(event.data.delta)); };
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run({
    ...base,
    minion: { ...base.minion, model: 'gem' },
    capabilities: [{
      name: 'workspace.read',
      description: 'Read file',
      parameters: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', additionalProperties: false, properties: { path: { type: 'string' } } },
    }],
  });

  assert.equal(result.error, undefined);
  assert.equal(result.text, 'Gemini verified.');
  assert.equal(streamedTools.join(''), 'workspace__read{"path":"index.ts"}');
  assert.equal(requests[0]!.path, '/v1beta/models/gemini-3-flash-preview:streamGenerateContent?alt=sse');
  assert.equal(requests[0]!.apiKeyHeader, 'AIzaSyFixtureKey1234567890');
  assert.ok(requests[0]!.body.systemInstruction.parts[0].text.length > 0);
  assert.equal(requests[0]!.body.tools[0].functionDeclarations[0].parameters.$schema, undefined);
  assert.equal(requests[0]!.body.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined);
  assert.deepEqual(requests[0]!.body.generationConfig, {
    maxOutputTokens: 4096,
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
  });

  // Step 2 replays thoughtSignature on both thought part and functionCall part, plus functionResponse
  const step2Contents = requests[1]!.body.contents as any[];
  assert.deepEqual(step2Contents.map(c => c.role), ['user', 'model', 'user']);
  assert.equal(step2Contents[1].parts[0].thought, true);
  assert.equal(step2Contents[1].parts[0].thoughtSignature, 'c2lnX3Rob3VnaHQ=');
  assert.equal(step2Contents[1].parts[1].functionCall.name, 'workspace__read');
  assert.equal(step2Contents[1].parts[1].thoughtSignature, 'c2lnX2NhbGw=');
  assert.equal(step2Contents[2].parts[0].functionResponse.name, 'workspace__read');
  assert.equal(step2Contents[2].parts[0].functionResponse.id, 'gem_tc_1');

  assert.deepEqual(result.usage, {
    inputTokens: 640,
    outputTokens: 40,
    totalTokens: 680,
    cachedInputTokens: 480,
    reasoningTokens: 12,
  });
});

test('mixed-protocol team runs anthropic-messages planner, openaichat worker, and openairesponses coordinator in one Runtime session', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-mixed-proto-'));
  let telemetryRef: FileTelemetry | undefined;
  t.after(async () => {
    await telemetryRef?.flush().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });

  const seenPaths: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seenPaths.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');

    // 1. Anthropic planner -> spawns openaichat worker + openairesponses coordinator with stepBack:true
    if (req.url === '/v1/messages') {
      const hireWire = body.tools.find((tool: any) => tool.name === 'hire').name;
      res.end(JSON.stringify({
        id: 'msg_plan',
        type: 'message',
        role: 'assistant',
        stop_reason: 'tool_use',
        content: [{
          type: 'tool_use',
          id: 'toolu_team_1',
          name: hireWire,
          input: {
            stepBack: true,
            members: [
              {
                name: 'builder',
                model: 'worker-chat',
                instructions: 'Implement module',
                capabilities: ['sleep'],
              },
              {
                name: 'verifier',
                model: 'coord-responses',
                instructions: 'Deliver final output',
                waitFor: ['builder'],
                contacts: ['user'],
                capabilities: [{ name: 'send', delegable: false }, { name: 'sleep', delegable: false }],
              },
            ],
          },
        }],
        usage: { input_tokens: 100, cache_read_input_tokens: 400, output_tokens: 50 },
      }));
      return;
    }

    // 2. OpenAI Chat worker -> replies with completed summary
    if (req.url === '/v1/chat/completions') {
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: 'Module built cleanly.', tool_calls: [{ id: 'sleep-builder', type: 'function', function: { name: 'sleep', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230, prompt_tokens_details: { cached_tokens: 150 } },
      }));
      return;
    }

    // 3. OpenAI Responses coordinator -> wakes on builder settlement and calls send to "user"
    if (req.url === '/v1/responses') {
      const hasToolOutput = body.input.some((item: any) => item.type === 'function_call_output');
      if (!hasToolOutput) {
        const sendWire = body.tools.find((tool: any) => tool.name === 'send').name;
        res.end(JSON.stringify({
          id: 'resp_coord_1',
          status: 'completed',
          output: [{
            type: 'function_call',
            call_id: 'call_complete_1',
            name: sendWire,
            arguments: JSON.stringify({ to: 'user', content: 'Mixed-protocol team delivered!' }),
          }, { type: 'function_call', call_id: 'sleep_coord', name: 'sleep', arguments: '{}' }],
          usage: { input_tokens: 300, input_tokens_details: { cached_tokens: 200 }, output_tokens: 25, total_tokens: 325 },
        }));
      } else {
        res.end(JSON.stringify({
          id: 'resp_coord_2',
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }],
          usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
        }));
      }
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  const models = {
    'planner-anthropic': {
      model: 'claude-sonnet-4-5',
      protocol: 'anthropicmessages',
      baseUrl,
      apiKey: 'sk-ant-test-key',
      stream: false,
      inputCostPerMillion: 3,
      cachedInputCostPerMillion: 0.3,
      outputCostPerMillion: 15,
    },
    'coord-responses': {
      model: 'gpt-5-mini',
      protocol: 'openairesponses',
      baseUrl,
      apiKey: 'sk-oai-test-key',
      stream: false,
      inputCostPerMillion: 1,
      cachedInputCostPerMillion: 0.1,
      outputCostPerMillion: 4,
    },
    'worker-chat': {
      model: 'deepseek-chat',
      protocol: 'openaichat',
      baseUrl,
      apiKey: 'sk-ds-test-key',
      stream: false,
      // Intentionally omit pricing on worker-chat to verify partial pricing tracking alongside multi-protocol cloud cache
    },
  };

  const telemetry = new FileTelemetry(dir, models, undefined, { runId: 'mixed-proto-run' });
  telemetryRef = telemetry;
  const adapter = new OpenAIAdapter(models);
  const orgCaps = createOrgCapabilities();
  const runtime = new Runtime({
    workspace: dir,
    runner: fixtureRunner(adapter),
    capabilities: orgCaps,
    telemetry,
    validModels: Object.keys(models),
  });
  await runtime.start({
    name: 'architect',
    model: 'planner-anthropic',
    instructions: 'Coordinate team',
    capabilities: orgCaps.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'Ship feature across mixed protocols',
  });
  const outcome = await runtime.run();
  const ledger = await telemetry.finish();

  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output, 'Mixed-protocol team delivered!');
  assert.deepEqual(new Set(seenPaths), new Set(['/v1/messages', '/v1/chat/completions', '/v1/responses']));
  assert.equal(ledger.pricingConfigured, false, 'worker-chat omitted pricing so run-level pricingConfigured is false');
  assert.equal(ledger.estimatedCost, null);
  assert.equal(ledger.byModel['planner-anthropic']?.cachedInputTokens, 400);
  assert.equal(ledger.byModel['worker-chat']?.cachedInputTokens, 150);
  assert.equal(ledger.byModel['coord-responses']?.cachedInputTokens, 200);
  assert.equal(ledger.usage.cachedInputTokens, 750);

  // When worker-chat also sets pricing, telemetry.setPrices computes exact cross-protocol USD cost + savedCacheCost
  telemetry.setPrices({
    ...models,
    'worker-chat': {
      ...models['worker-chat'],
      inputCostPerMillion: 0.5,
      cachedInputCostPerMillion: 0.05,
      outputCostPerMillion: 2,
    },
  });
  // Re-check summary when prices are configured for all aliases
  const pricedTelemetry = new FileTelemetry(join(dir, 'priced'), {
    ...models,
    'worker-chat': { ...models['worker-chat'], inputCostPerMillion: 0.5, cachedInputCostPerMillion: 0.05, outputCostPerMillion: 2 },
  });
  pricedTelemetry.emit({ type: 'model.complete', model: 'planner-anthropic', usage: ledger.byModel['planner-anthropic'] });
  pricedTelemetry.emit({ type: 'model.complete', model: 'worker-chat', usage: ledger.byModel['worker-chat'] });
  pricedTelemetry.emit({ type: 'model.complete', model: 'coord-responses', usage: ledger.byModel['coord-responses'] });
  const pricedSummary = pricedTelemetry.summary();
  assert.equal(pricedSummary.pricingConfigured, true);
  assert.ok((pricedSummary.estimatedCost ?? 0) > 0);
  assert.ok((pricedSummary.savedCacheCost ?? 0) > 0);
});

test('compactWireHistory stabilizes short-history cutoff, LlmRunner recovers from context_length overflow using contextWindowTokens, and adapter records ttftMs + prompt_cache_key', async t => {
  // 1. Short bulky histories (length 9, 10, 11 -> rawCutoff 3, 4, 5) keep fixed cutoff=3 across steps to avoid KV thrashing
  const big = 'B'.repeat(2500);
  const mkHist = (len: number): ChatMessage[] => Array.from({ length: len }, (_, i) => (
    i === 0
      ? { role: 'user' as const, content: 'start' }
      : i % 2 === 1
        ? { role: 'assistant' as const, content: null, toolCalls: [{ id: `c-${i}`, name: 'workspace.read', arguments: '{}' }] }
        : { role: 'tool' as const, content: big, toolCallId: `c-${i - 1}` }
  ));
  const f9 = compactWireHistory(mkHist(9), 3_000);
  const f10 = compactWireHistory(mkHist(10), 3_000);
  const f11 = compactWireHistory(mkHist(11), 3_000);
  assert.deepEqual(f10.slice(0, 9), f9, 'cutoff stays anchored at 3 when length grows 9 -> 10');
  assert.deepEqual(f11.slice(0, 9), f9, 'cutoff stays anchored at 3 when length grows 9 -> 11');

  // 2. Local HTTP server verifying ttftMs on SSE, prompt_cache_key on Responses (and NOT on non-OpenAI chat baseUrl), plus context_length auto-recovery
  const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
  let overflowOnce = true;
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as Record<string, unknown>;
    seenBodies.push({ path: req.url ?? '', body });
    if (req.url === '/v1/responses' && overflowOnce) {
      overflowOnce = false;
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'This model maximum context length is exceeded: context_length_exceeded' } }));
      return;
    }
    if (req.url === '/v1/responses') {
      res.setHeader('content-type', 'text/event-stream');
      // Immediate SSE keep-alive & lifecycle framing must NOT prematurely trigger ttftMs
      res.write(': keep-alive\n\n');
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: 'response.created', response: { status: 'in_progress' } })}\n\n`);
      await new Promise(resolve => setTimeout(resolve, 25));
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Recovered cleanly' })}\n\n`);
      res.write(`event: response.completed\ndata: ${JSON.stringify({
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Recovered cleanly' }] }],
          usage: { input_tokens: 40, output_tokens: 5, total_tokens: 45 },
        },
      })}\n\n`);
      res.end();
      return;
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'chat ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  const adapter = new OpenAIAdapter({
    resp: { model: 'gpt-5', protocol: 'openai-responses', baseUrl, apiKey: 'sk-test', contextWindowTokens: 32_768 },
    customChat: { model: 'deepseek-chat', protocol: 'openai-chat', baseUrl, apiKey: 'sk-test', stream: false },
  });
  assert.equal(adapter.contextWindowTokens('resp'), 32_768);
  assert.equal(adapter.contextWindowTokens('customChat'), undefined);

  const runner = new LlmRunner(adapter, { maxSteps: 2 });
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const hugeToolHistory: ChatMessage[] = [
    { role: 'user', content: 'U'.repeat(4000) },
    { role: 'assistant', content: null, toolCalls: [{ id: 't1', name: 'workspace.read', arguments: '{}' }] },
    { role: 'tool', content: 'X'.repeat(5000), toolCallId: 't1' },
    { role: 'assistant', content: 'mid' },
  ];
  const res = await runner.run({
    minion: { id: 'm1', name: 'worker', model: 'resp', instructions: 'do work', capabilities: [], status: 'running', history: hugeToolHistory },
    messages: [{ id: 'msg-1', from: 'user', to: 'm1', content: 'finish', timestamp: new Date().toISOString() }],
    history: hugeToolHistory,
    capabilities: [],
    workspace: process.cwd(),
    signal: new AbortController().signal,
    invoke: async () => ({}),
    emit: ev => events.push({ type: ev.type, data: ev.data }),
  });
  assert.equal(res.error, undefined, 'LlmRunner must recover from context_length error via aggressive wire folding');
  assert.equal(res.text, 'Recovered cleanly');
  assert.equal(seenBodies.length, 2);
  assert.equal(typeof seenBodies[0]!.body.prompt_cache_key, 'string', 'Responses API should receive stable prompt_cache_key');
  assert.equal(seenBodies[1]!.body.prompt_cache_key, seenBodies[0]!.body.prompt_cache_key);
  const firstWireSize = JSON.stringify(seenBodies[0]!.body.input).length;
  const retryWireSize = JSON.stringify(seenBodies[1]!.body.input).length;
  assert.ok(retryWireSize < firstWireSize, 'retry after context_length error must send aggressively compacted wire history');
  let attempts = 0;
  const tooSmall = new LlmRunner({ complete: async () => { attempts++; throw new Error('context_length_exceeded'); } }, { maxSteps: 2 });
  const failed = await tooSmall.run(context(async () => ({})));
  assert.match(failed.error ?? '', /context_length_exceeded/);
  assert.equal(attempts, 1, 'no identical retry if nothing can be folded');
  const completeEvent = events.find(e => e.type === 'model.complete');
  assert.equal(typeof completeEvent?.data?.ttftMs, 'number', 'model.complete should record ttftMs from SSE');
  assert.ok((completeEvent?.data?.ttftMs as number) >= 10);

  // Verify non-OpenAI chat baseUrl does NOT send prompt_cache_key (avoids 400 on strict third-party gateways)
  await adapter.complete({
    model: 'customChat',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [],
    cacheKey: 'claw-test-key',
  });
  assert.equal(seenBodies[2]!.body.prompt_cache_key, undefined);
});

test('LlmRunner defaults to unbounded maxSteps (0), shares cacheKey across unbriefed co-workers with identical capabilities, and bounds read-only batch concurrency', async () => {
  // 1. Default maxSteps=0 runs >28 steps without arbitrary cutoff, and co-workers without brief share cacheKey
  let steps = 0;
  const seenCacheKeys: string[] = [];
  const adapter: ModelAdapter = {
    async complete(req) {
      if (req.cacheKey) seenCacheKeys.push(req.cacheKey);
      steps++;
      if (steps <= 28) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: `s-${steps}`, name: 'workspace.read', arguments: JSON.stringify({ path: `file-${steps}.ts` }) }],
          },
          usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 },
        };
      }
      // Leave the production default untouched through request 29, then bound both scripted wakes.
      runner.setMaxSteps(steps === 29 ? 29 : 1);
      return { message: { role: 'assistant', content: 'finished-29' }, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
    },
  };
  const readCap: Capability = {
    name: 'workspace.read',
    description: 'Read',
    readOnly: true,
    parameters: { type: 'object', properties: {} },
    execute: async () => 'ok',
  };
  const runner = new LlmRunner(adapter);
  const resA = await runner.run({
    ...context(async (_name, args) => `content:${String(args.path)}`),
    capabilities: [readCap],
    minion: { id: 'minion-1', name: 'w1', model: 'm', instructions: 'a', capabilities: [], status: 'running', history: [] },
  });
  assert.equal(resA.text, 'finished-29');
  assert.equal(resA.yieldReason, 'max_steps');
  assert.equal(steps, 29);

  const keyWorker1 = seenCacheKeys[0]!;
  seenCacheKeys.length = 0;
  await runner.run({
    ...context(async () => 'ok'),
    capabilities: [readCap],
    minion: { id: 'minion-2', name: 'w2', model: 'm', instructions: 'b', capabilities: [], status: 'running', history: [] },
  });
  assert.equal(seenCacheKeys[0], keyWorker1, 'co-workers sharing workspace, model, and capabilities must share cacheKey even without brief');

  // 2. Contiguous read-only batch respects maxReadConcurrency while preserving original toolCallId order
  let inFlight = 0;
  let peakReads = 0;
  const batchAdapter: ModelAdapter = {
    async complete(req) {
      if (!req.messages.some(m => m.role === 'tool')) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: Array.from({ length: 10 }, (_, idx) => ({
              id: `r-${idx}`,
              name: 'workspace.read',
              arguments: JSON.stringify({ idx }),
            })),
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      return { message: { role: 'assistant', content: 'batch-done' }, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 } };
    },
  };
  const boundedRunner = new LlmRunner(batchAdapter, { maxSteps: 2, maxReadConcurrency: 3 });
  const batchRes = await boundedRunner.run({
    ...context(async (_name, args) => {
      inFlight++;
      peakReads = Math.max(peakReads, inFlight);
      await new Promise(r => setTimeout(r, 12));
      inFlight--;
      return `val-${String(args.idx)}`;
    }),
    capabilities: [readCap],
  });
  assert.equal(peakReads, 3, 'contiguous read-only batch must cap concurrency at maxReadConcurrency');
  const toolOutputs = batchRes.history?.filter(m => m.role === 'tool').map(m => `${m.toolCallId}:${m.content}`) ?? [];
  assert.deepEqual(toolOutputs, Array.from({ length: 10 }, (_, idx) => `r-${idx}:val-${idx}`));
});

test('KV prefix cache stays intact across mid-wake gate updates, mid-wake drainMessages reasoning replay, and one-shot workspaceOverview', async t => {
  // 1. Mid-wake acceptanceGate changes must NOT mutate messages[0]; gate delta and one-shot workspaceOverview attach at wire tail.
  const systems: string[] = [];
  const tails: string[] = [];
  let activeGate: { command?: string } | undefined;
  let step = 0;
  const gateAdapter: ModelAdapter = {
    async complete(req) {
      step++;
      systems.push(req.messages[0]?.content ?? '');
      tails.push(req.messages[req.messages.length - 1]?.content ?? '');
      if (step === 1) {
        activeGate = { command: 'npm test' };
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'c1', name: 'workspace.read', arguments: '{"path":"a.ts"}' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      if (step === 2) {
        return {
          message: { role: 'assistant', content: null, toolCalls: [{ id: 'c2', name: 'workspace.read', arguments: '{"path":"b.ts"}' }] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return { message: { role: 'assistant', content: 'done' }, usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } };
    },
  };
  const gateBase = context(async () => ({ ok: true }));
  const gateCtx: RunnerContext = {
    ...gateBase,
    minion: { ...gateBase.minion, contacts: ['user'] },
    capabilities: [
      { name: 'workspace.read', description: 'read', parameters: { type: 'object' }, readOnly: true },
      { name: 'send', description: 'send', parameters: { type: 'object' } },
    ],
    workspaceOverview: 'Workspace layout: src/, tests/, package.json\nGit branch: main',
    get acceptanceGate() { return activeGate; },
  };
  const gateRes = await new LlmRunner(gateAdapter, { maxSteps: 3 }).run(gateCtx);
  assert.equal(gateRes.text, 'done');
  assert.equal(systems.length, 3);
  assert.equal(systems[1], systems[0], 'mid-wake gate update must never mutate messages[0]');
  assert.equal(systems[2], systems[0], 'messages[0] must remain byte-identical across all steps');
  assert.doesNotMatch(systems[0]!, /Workspace layout:/, 'workspaceOverview must not pollute messages[0]');
  assert.match(tails[0]!, /Workspace layout: src\/, tests\/, package\.json/, 'step 0 tail receives one-shot workspaceOverview');
  assert.doesNotMatch(tails[1]!, /Workspace layout:/, 'workspaceOverview must not repeat on step 1');
  assert.match(tails[1]!, /Acceptance gate: command="npm test"/, 'mid-wake gate change attaches append-only at tail');
  assert.match(tails[2]!, /Acceptance gate: command="npm test"/, 'gate changes remain visible until the pinned value is restored');

  // 2. Mid-wake user notice immediately after a tool message must NOT strip earlier in-wake reasoning_content.
  const wireBodies: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    wireBodies.push(JSON.parse(raw));
    res.setHeader('content-type', 'application/json');
    res.end(okBody);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ m: { model: 'deepseek', baseUrl: `http://127.0.0.1:${address.port}/v1`, stream: false } });
  await adapter.complete({
    model: 'm',
    messages: [
      { role: 'user', content: 'old finished wake' },
      { role: 'assistant', content: 'old wake final reply', reasoningContent: 'old-wake-thought' },
      { role: 'user', content: 'current wake start' },
      { role: 'assistant', content: null, reasoningContent: 'step-1-thought', toolCalls: [{ id: 'tc1', name: 'workspace.read', arguments: '{}' }] },
      { role: 'tool', content: '{"ok":true}', toolCallId: 'tc1' },
      { role: 'user', content: '[Message m2 from system] mid-wake notice' },
      { role: 'assistant', content: null, reasoningContent: 'step-2-thought', toolCalls: [{ id: 'tc2', name: 'workspace.read', arguments: '{}' }] },
      { role: 'tool', content: '{"ok":true}', toolCallId: 'tc2' },
    ],
    capabilities: [{ name: 'workspace.read', description: 'read', parameters: { type: 'object' } }],
  });
  const sentMsgs = wireBodies[0].messages;
  assert.equal(sentMsgs[1].reasoning_content, undefined, 'completed previous wake reasoning must still be stripped');
  assert.equal(sentMsgs[3].reasoning_content, 'step-1-thought', 'in-wake reasoning before mid-wake tool-adjacent user notice must stay intact for KV cache');
  assert.equal(sentMsgs[6].reasoning_content, 'step-2-thought', 'latest in-wake reasoning must stay intact');

  // 3. Across separate wakes of the same minion in Runtime, setting an acceptanceGate in Wake #1 must NOT mutate messages[0] in Wake #2!
  const wakeSystems: string[] = [];
  const wakeTails: string[] = [];
  const orgCaps = createOrgCapabilities();
  const orgGrants = orgCaps.map(c => ({ name: c.name, delegable: true }));
  let rootWake = 0;
  const crossWakeAdapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      if (sys.includes('Current actor: root')) {
        wakeSystems.push(sys);
        wakeTails.push(req.messages[req.messages.length - 1]?.content ?? '');
        rootWake++;
        if (rootWake === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'sp1',
                name: 'hire',
                arguments: JSON.stringify({
                  members: [{ name: 'child', model: 'm', instructions: 'ping root', capabilities: ['send', 'sleep'] }],
                  stepBack: true,
                }),
              }],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: { role: 'assistant', content: null, toolCalls: [
            { id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'ok' }) },
            { id: 'sleep', name: 'sleep', arguments: '{}' },
          ] },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: { role: 'assistant', content: null, toolCalls: [
            { id: 's1', name: 'send', arguments: JSON.stringify({ to: 'root', content: 'finished' }) },
            { id: 'sleep', name: 'sleep', arguments: '{}' },
          ] },
        usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
      };
    },
  };
  const crossRt = new Runtime({ workspace: process.cwd(), capabilities: orgCaps, runner: fixtureRunner(crossWakeAdapter) });
  await crossRt.start({ name: 'root', model: 'm', instructions: 'coord', capabilities: orgGrants });
  const crossRes = await crossRt.run();
  assert.equal(crossRes.status, 'completed');
  assert.equal(wakeSystems.length, 2);
  assert.equal(wakeSystems[1], wakeSystems[0], 'Wake #2 messages[0] must stay byte-identical to Wake #1 across separate wakes');
  assert.match(wakeTails[1]!, /finished/);
});

test('buildSystemPrompt and Runtime inject agentsInstructions in shared prefix when present and omit when empty', async () => {
  const withoutAgents = buildSystemPrompt({
    minion: { id: 'm0', name: 'root', instructions: 'Do task', model: 'm', capabilities: [], status: 'running', history: [] },
    workspace: '/ws',
    capabilities: [],
  });
  assert.doesNotMatch(withoutAgents, /AGENTS\.md/);

  const blankAgents = buildSystemPrompt({
    minion: { id: 'm0', name: 'root', instructions: 'Do task', model: 'm', capabilities: [], status: 'running', history: [] },
    workspace: '/ws',
    capabilities: [],
    agentsInstructions: '   \n\t  ',
  });
  assert.equal(blankAgents, withoutAgents);

  const seenSystems: string[] = [];
  let rootSteps = 0;
  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = String(req.messages[0]?.content ?? '');
      seenSystems.push(sys);
      if (sys.includes('Current actor: root')) {
        rootSteps++;
        if (rootSteps === 1) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [{
                id: 'sp1',
                name: 'hire',
                arguments: JSON.stringify({ members: [{ name: 'worker', model: 'm', instructions: 'Work', capabilities: ['sleep'], initialMessage: 'go' }] }),
              }],
            },
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          };
        }
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'u1', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'done' }) },
              { id: 'sleep-root', name: 'sleep', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 },
        };
      }
      return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'sleep-worker', name: 'sleep', arguments: '{}' }] }, usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
    },
  };
  const caps = createOrgCapabilities();
  const rt = new Runtime({
    workspace: process.cwd(),
    capabilities: caps,
    runner: fixtureRunner(adapter),
    agentsInstructions: '[AGENTS.md (global: /home/.clawminions/AGENTS.md)]\nAlways verify.',
  });
  await rt.start({
    name: 'root',
    model: 'm',
    instructions: 'Coordinate',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
  });
  const res = await rt.run();
  assert.equal(res.status, 'completed');
  assert.equal(seenSystems.length, 3);
  for (const sys of seenSystems) {
    const agentsIdx = sys.indexOf('Instructions (AGENTS.md):');
    const actorIdx = sys.indexOf('Current actor:');
    assert.ok(agentsIdx > 0 && actorIdx > agentsIdx, 'AGENTS.md must appear in shared prefix before per-member identity');
    assert.match(sys, /Always verify\./);
  }
});

test('OpenAIAdapter enforces global FIFO request concurrency with onQueued/onAcquired, AbortSignal cancellation, and hot setModels resize', async t => {
  let inFlight = 0;
  let peakInFlight = 0;
  const startedOrder: string[] = [];
  const gates = new Map<string, () => void>();
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const label = String(body.messages?.[0]?.content ?? '');
    inFlight++;
    peakInFlight = Math.max(peakInFlight, inFlight);
    startedOrder.push(label);
    await new Promise<void>(resolve => {
      if (label.startsWith('hold-')) gates.set(label, resolve);
      else setTimeout(resolve, 25);
    });
    inFlight--;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: `ok:${label}` }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');
  const models = { m: { model: 'demo', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false } };

  // 1. 6 concurrent requests with maxConcurrent=2 stay <= 2 in flight, preserve strict FIFO order, and invoke onQueued/onAcquired
  const adapter = new OpenAIAdapter(models, { maxConcurrent: 2 });
  const queuedLog: Array<{ label: string; position: number; active: number; limit: number }> = [];
  const acquiredLog: string[] = [];
  const labels = ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'];
  const results = await Promise.all(labels.map(label => adapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: label }],
    capabilities: [],
    onQueued: info => queuedLog.push({ label, ...info }),
    onAcquired: () => acquiredLog.push(label),
  })));
  assert.equal(peakInFlight, 2, 'peak in-flight requests must not exceed maxConcurrent');
  assert.deepEqual(startedOrder, labels, 'requests must leave the FIFO queue in submission order');
  assert.deepEqual(results.map(r => r.message.content), labels.map(l => `ok:${l}`));
  assert.deepEqual(queuedLog.map(q => q.label), ['r3', 'r4', 'r5', 'r6']);
  assert.deepEqual(queuedLog.map(q => q.position), [1, 2, 3, 4]);
  assert.deepEqual(acquiredLog, ['r3', 'r4', 'r5', 'r6']);

  // 2. AbortSignal cancels a queued request immediately without leaking slots or blocking subsequent waiters
  inFlight = 0; peakInFlight = 0; startedOrder.length = 0; gates.clear();
  const abortAdapter = new OpenAIAdapter(models, { maxConcurrent: 1 });
  const pHold = abortAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hold-a' }], capabilities: [] });
  await new Promise(r => setTimeout(r, 15));
  const ac = new AbortController();
  let queuedAborted = false;
  const pCancel = abortAdapter.complete({
    model: 'm',
    messages: [{ role: 'user', content: 'hold-cancel' }],
    capabilities: [],
    signal: ac.signal,
    onQueued: () => { queuedAborted = true; },
  });
  const pAfter = abortAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'after-cancel' }], capabilities: [] });
  assert.equal(queuedAborted, true);
  ac.abort(new Error('user cancelled queued request'));
  await assert.rejects(pCancel, /user cancelled queued request/);
  gates.get('hold-a')?.();
  const [resHold, resAfter] = await Promise.all([pHold, pAfter]);
  assert.equal(resHold.message.content, 'ok:hold-a');
  assert.equal(resAfter.message.content, 'ok:after-cancel');
  assert.deepEqual(startedOrder, ['hold-a', 'after-cancel'], 'aborted queued waiter must never start HTTP request');

  // 3. Hot-resizing maxConcurrent via setModels immediately drains waiting requests in FIFO order
  inFlight = 0; peakInFlight = 0; startedOrder.length = 0; gates.clear();
  const resizeAdapter = new OpenAIAdapter(models, { maxConcurrent: 1 });
  const h1 = resizeAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hold-1' }], capabilities: [] });
  const h2 = resizeAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hold-2' }], capabilities: [] });
  const h3 = resizeAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hold-3' }], capabilities: [] });
  const h4 = resizeAdapter.complete({ model: 'm', messages: [{ role: 'user', content: 'hold-4' }], capabilities: [] });
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(startedOrder, ['hold-1'], 'only 1 request active before resize');
  resizeAdapter.setModels(models, { maxConcurrent: 3 });
  await new Promise(r => setTimeout(r, 25));
  assert.deepEqual(startedOrder, ['hold-1', 'hold-2', 'hold-3'], 'raising limit to 3 immediately releases next 2 FIFO waiters');
  assert.equal(peakInFlight, 3);
  gates.get('hold-1')?.();
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(startedOrder, ['hold-1', 'hold-2', 'hold-3', 'hold-4']);
  gates.get('hold-2')?.(); gates.get('hold-3')?.(); gates.get('hold-4')?.();
  await Promise.all([h1, h2, h3, h4]);
});

test('Runtime concurrencyScope="request" wakes multiple minions concurrently for tools while serializing LLM calls through FIFO queue and updating RunView on model.queued', async t => {
  let inFlightHttp = 0;
  let peakHttp = 0;
  let activeTools = 0;
  let peakTools = 0;
  let rootCalls = 0;
  const workerCalls = new Map<string, number>();

  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const sys = String(body.messages?.[0]?.content ?? '');
    inFlightHttp++;
    peakHttp = Math.max(peakHttp, inFlightHttp);
    await new Promise(r => setTimeout(r, 30));
    inFlightHttp--;
    res.setHeader('content-type', 'application/json');
    if (sys.includes('Current actor: lead')) {
      rootCalls++;
      if (rootCalls === 1) {
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'st-1',
                type: 'function',
                function: {
                  name: 'hire',
                  arguments: JSON.stringify({
                    stepBack: true,
                    members: [
                      { name: 'w1', model: 'm', instructions: 'Run slow_tool', capabilities: ['slow_tool', 'sleep'] },
                      { name: 'w2', model: 'm', instructions: 'Run slow_tool', capabilities: ['slow_tool', 'sleep'] },
                      { name: 'w3', model: 'm', instructions: 'Run slow_tool', capabilities: ['slow_tool', 'sleep'] },
                      {
                        name: 'finisher',
                        model: 'm',
                        instructions: 'Deliver final',
                        waitFor: ['w1', 'w2', 'w3'],
                        contacts: ['user'],
                        capabilities: ['send', 'sleep'],
                      },
                    ],
                  }),
                },
              }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }));
      return;
    }
    if (sys.includes('Current actor: finisher')) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'done-1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'all done' }) } }, { id: 'sleep-finisher', type: 'function', function: { name: 'sleep', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      }));
      return;
    }
    const match = sys.match(/Current actor: (w\d)/);
    const workerName = match?.[1] ?? 'w?';
    const count = (workerCalls.get(workerName) ?? 0) + 1;
    workerCalls.set(workerName, count);
    if (count === 1) {
      res.end(JSON.stringify({
        choices: [{
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: `tool-${workerName}`, type: 'function', function: { name: 'slow_tool', arguments: '{}' } }],
          },
          finish_reason: 'tool_calls',
        }],
        usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: `${workerName} finished`, tool_calls: [{ id: `sleep-${workerName}`, type: 'function', function: { name: 'sleep', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address(); assert.ok(addr && typeof addr !== 'string');

  const adapter = new OpenAIAdapter(
    { m: { model: 'demo', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false } },
    { maxConcurrent: 1 },
  );
  const slowTool: Capability = {
    name: 'slow_tool',
    description: 'Slow tool to verify parallel minion execution',
    parameters: { type: 'object', properties: {} },
    execute: async () => {
      activeTools++;
      peakTools = Math.max(peakTools, activeTools);
      await new Promise(r => setTimeout(r, 80));
      activeTools--;
      return { ok: true };
    },
  };
  const caps = [...createOrgCapabilities(), slowTool];
  const recordedEvents: RuntimeEvent[] = [];
  const view = initialView();
  let sawQueuedInView = false;
  let sawClearedAfterStart = false;
  const rt = new Runtime({
    workspace: process.cwd(),
    capabilities: caps,
    runner: fixtureRunner(adapter),
    limits: { maxConcurrent: 1 },
    concurrencyScope: 'request',
    telemetry: {
      emit(event) {
        recordedEvents.push(event);
        reduce(view, event);
        if (event.type === 'model.queued' && event.minionId) {
          const member = view.members[event.minionId];
          if (member?.status === 'queued' && typeof member.queuePosition === 'number' && member.queuePosition >= 1) {
            sawQueuedInView = true;
          }
        }
        if (event.type === 'model.start' && event.minionId && sawQueuedInView) {
          const member = view.members[event.minionId];
          if (member?.status === 'running' && member.queuePosition === undefined) {
            sawClearedAfterStart = true;
          }
        }
      },
    },
  });
  await rt.start({
    name: 'lead',
    model: 'm',
    instructions: 'Spawn team',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
  });
  const outcome = await rt.run();
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.output, 'all done');
  assert.equal(peakHttp, 1, 'global FIFO request queue must cap concurrent HTTP model calls at 1');
  assert.ok(peakTools >= 2, `minions must wake and run tools concurrently even with maxConcurrent=1 (peakTools=${peakTools})`);
  assert.ok(recordedEvents.some(e => e.type === 'model.queued'), 'queued requests must emit ephemeral model.queued');
  assert.equal(sawQueuedInView, true, 'RunView must reflect queued status and queuePosition on model.queued');
  assert.equal(sawClearedAfterStart, true, 'RunView must restore running status and clear queuePosition on model.start');
});



