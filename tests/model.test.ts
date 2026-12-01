import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OpenAIAdapter } from '../src/adapters/llm/index.js';
import { LlmRunner } from '../src/runners/llm-loop/index.js';
import type { RunnerContext } from '../src/core/types/index.js';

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
  const result = await new LlmRunner(adapter).run(context(async (name, args) => { called.push({ name, args }); return { content: 'fixture notes' }; }));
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

test('runner converts malformed tool arguments and unknown tools into feedback, not crashes', async () => {
  let calls = 0, invoked = 0;
  const adapter = { complete: async () => ({ message: ++calls === 1 ? { role: 'assistant' as const, content: null, toolCalls: [{ id: 'bad-json', name: 'workspace.read', arguments: '{' }, { id: 'bad-tool', name: 'not-granted', arguments: '{}' }] } : { role: 'assistant' as const, content: 'Recovered.' }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }) };
  const result = await new LlmRunner(adapter).run(context(async () => { invoked++; return {}; }));
  assert.equal(result.text, 'Recovered.'); assert.equal(invoked, 0);
  const feedback = result.history?.filter(m => m.role === 'tool');
  assert.equal(feedback?.length, 2); assert.ok(feedback?.every(m => /error|invalid|unknown|not.*(?:available|grant)/i.test(m.content ?? '')));
});

test('adapter rejects unknown aliases and HTTP failure with useful diagnostics', async t => {
  const server = createServer((_req, res) => { res.statusCode = 429; res.end('{"error":{"message":"fixture rate limited"}}'); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ rate: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1` } });
  const request = { model: 'rate', messages: [], capabilities: [] };
  await assert.rejects(adapter.complete({ ...request, model: 'absent' }), /alias|unknown|configured/i);
  await assert.rejects(adapter.complete(request), /429|rate limited/i);
});

