import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { OpenAIAdapter, ModelRequestError } from '../../../src/adapters/llm/index.js';
import { readSseResponse, assembleSseText } from '../../../src/adapters/llm/transport.js';

const frame = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const chatDelta = frame({ choices: [{ delta: { content: 'partial' } }] });
const anthropicDelta = frame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } });
const responsesDelta = frame({ type: 'response.output_text.delta', delta: 'partial' });
const geminiDelta = frame({ candidates: [{ content: { parts: [{ text: 'partial' }] } }] });
const streamResponse = (text: string): Response => new Response(text, { headers: { 'content-type': 'text/event-stream' } });

for (const [protocol, text] of [
  ['openai-chat', chatDelta],
  ['anthropic-messages', anthropicDelta],
  ['openai-responses', responsesDelta],
  ['google-gemini', geminiDelta],
] as const) {
  test(`${protocol}: stream observer reports the first token once, before nonempty deltas`, async () => {
    const events: string[] = [];
    const wire = 'data:   \n\n' + text.replace('partial', '') + text + text;
    await assert.rejects(readSseResponse(streamResponse(wire), protocol, undefined, undefined,
      () => events.push('first'), delta => events.push(`${delta.kind}:${delta.text}`)), /ended before/);
    assert.deepEqual(events, ['first', 'text:partial', 'text:partial']);
  });

  test(`${protocol}: EOF after a delta is a retryable connection failure`, async () => {
    await assert.rejects(readSseResponse(streamResponse(text), protocol), (error: any) => {
      assert.equal(error.retryable, true);
      assert.equal(error.kind, 'connection');
      return true;
    });
    assert.throws(() => assembleSseText(text, protocol), /ended before/);
  });
}

test('SSE rejects malformed JSON and non-object data before processing deltas', async () => {
  for (const [wire, error] of [['data: {\n\n', /invalid JSON/], [frame([]), /chunk must be an object/]] as const) {
    assert.throws(() => assembleSseText(wire, 'openai-chat'), error);
    await assert.rejects(readSseResponse(streamResponse(wire), 'openai-chat'), error);
  }
});

test('Chat tool-call IDs mark TTFT without leaking into the tool preview', async () => {
  const wire = frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1' }] } }] });
  const events: string[] = [];
  await assert.rejects(readSseResponse(streamResponse(wire), 'openai-chat', undefined, undefined,
    () => events.push('first'), delta => events.push(delta.text)), /ended before/);
  assert.deepEqual(events, ['first']);
});

test('partial tool arguments cannot be returned as a successful completion', async () => {
  const text = frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'write', arguments: '{"path":"a' } }] } }] });
  await assert.rejects(readSseResponse(streamResponse(text), 'openai-chat'), /ended before completion/);
});

test('Chat accepts finish_reason without DONE and preserves trailing usage', async () => {
  const text = chatDelta + frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })
    + frame({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } });
  const result = await readSseResponse(streamResponse(text), 'openai-chat');
  assert.deepEqual(result.usage, { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 });
  assert.equal((result.choices as any[])[0].message.content, 'partial');
  await readSseResponse(streamResponse(chatDelta + 'data: [DONE]'), 'openai-chat');
});

test('Anthropic requires message_stop, not merely stop_reason', async () => {
  const text = anthropicDelta + frame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } });
  await assert.rejects(readSseResponse(streamResponse(text), 'anthropic-messages'), /message_stop/);
  const result = await readSseResponse(streamResponse(text + frame({ type: 'message_stop' })), 'anthropic-messages');
  assert.equal(result.stop_reason, 'end_turn');
});

test('Responses accepts native completed/done/incomplete terminal events without DONE', async () => {
  for (const type of ['response.completed', 'response.done', 'response.incomplete']) {
    const response = { status: type === 'response.incomplete' ? 'incomplete' : 'completed', output: [] };
    const result = await readSseResponse(streamResponse(responsesDelta + frame({ type, response })), 'openai-responses');
    assert.equal(result.status, response.status);
  }
  await assert.rejects(readSseResponse(streamResponse(responsesDelta + 'data: [DONE]\n\n'), 'openai-responses'), /response completion/);
  await assert.rejects(readSseResponse(streamResponse(frame({ type: 'response.failed', response: { error: { message: 'fixture failed' } } })), 'openai-responses'), /fixture failed/);
});

test('Responses flat error events stop the stream before any subsequent completion can authorize tools', async () => {
  const error = { code: 'context_length_exceeded', message: 'fixture context too long' };
  const terminal = frame({ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'function_call', call_id: 's', name: 'sleep', arguments: '{}' },
  ] } });
  for (const event of [
    frame({ type: 'error', ...error }),
    frame({ type: 'error', error }),
    `event: error\n${frame(error)}`,
    `event: error\n${frame({ type: 'invalid_request_error', ...error })}`,
  ]) {
    const wire = responsesDelta + event + terminal;
    const failed = (err: unknown) => err instanceof ModelRequestError && err.kind === 'context_length' && !err.retryable;
    await assert.rejects(readSseResponse(streamResponse(wire), 'openai-responses'), failed);
    assert.throws(() => assembleSseText(wire, 'openai-responses'), failed);
  }
});

test('empty successful HTTP bodies and heartbeat-only streams are transient, not malformed completions', async () => {
  const empty = (err: unknown) => err instanceof ModelRequestError && err.code === 'empty_response' && err.retryable;
  for (const protocol of ['openai-chat', 'openai-responses', 'anthropic-messages', 'google-gemini'] as const) {
    await assert.rejects(readSseResponse(streamResponse(': ping\n\n'), protocol), empty);
    assert.throws(() => assembleSseText('', protocol), empty);
  }
  const noBody = new Response(null, { headers: { 'content-type': 'text/event-stream' } });
  for (const first of [new Response(null, { status: 204 }), new Response('  '), noBody, streamResponse(': ping\n\n')]) {
    let attempts = 0;
    const adapter = new OpenAIAdapter({ m: { model: 'fixture' } }, {
      maxRetries: 1, retryBaseDelayMs: 1,
      fetch: async () => ++attempts === 1 ? first : streamResponse(chatDelta + 'data: [DONE]\n\n'),
    });
    const result = await adapter.complete({ model: 'm', messages: [], capabilities: [] });
    assert.equal(result.attempts, 2);
    assert.equal(result.message.content, 'partial');
  }
});

test('Responses never promotes provisional, incomplete or cancelled streamed calls to completed output', async () => {
  const call = { type: 'function_call', call_id: 's', name: 'sleep', arguments: '{}' };
  const added = frame({ type: 'response.output_item.added', output_index: 0, item: call });
  const done = (status: string) => frame({ type: 'response.output_item.done', output_index: 0, item: { ...call, status } });
  const completed = frame({ type: 'response.completed', response: { status: 'completed', output: [] } });
  let wire = '';
  let attempts = 0;
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', protocol: 'openai-responses' } }, {
    maxRetries: 1, retryBaseDelayMs: 1,
    fetch: async () => { attempts++; return streamResponse(wire); },
  });
  const complete = () => adapter.complete({ model: 'm', messages: [], capabilities: [] });
  for (const terminal of [
    completed,
    done('incomplete') + completed,
    done('completed') + frame({ type: 'response.cancelled' }),
    done('completed') + frame({ type: 'response.incomplete', response: { output: [call] } }),
    done('completed') + frame({ type: 'response.done', response: { status: 'cancelled' } }),
  ]) {
    attempts = 0;
    wire = added + terminal;
    await assert.rejects(complete(), (error: unknown) => error instanceof ModelRequestError && !error.retryable && error.code === 'incomplete');
    assert.equal(attempts, 1);
  }
  wire = added + done('incomplete') + frame({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } });
  await assert.rejects(complete(), (error: unknown) => error instanceof ModelRequestError && error.kind === 'length');
  wire = added + done('completed') + completed;
  assert.equal((await complete()).message.toolCalls?.[0]?.name, 'sleep');
});

test('Gemini accepts finishReason and prompt blocking feedback without DONE', async () => {
  for (const finishReason of ['STOP', 'MAX_TOKENS', 'SAFETY']) {
    const result = await readSseResponse(streamResponse(geminiDelta + frame({ candidates: [{ finishReason }] })), 'google-gemini');
    assert.equal((result.candidates as any[])[0].finishReason, finishReason);
  }
  const result = await readSseResponse(streamResponse(frame({ promptFeedback: { blockReason: 'SAFETY' } })), 'google-gemini');
  assert.deepEqual(result.promptFeedback, { blockReason: 'SAFETY' });
});

test('terminal frame and parser errors cancel an otherwise open body', async () => {
  for (const [protocol, text, fails] of [
    ['openai-chat', chatDelta + 'data: [DONE]', false],
    ['anthropic-messages', frame({ type: 'message_stop' }), false],
    ['openai-responses', frame({ type: 'response.completed', response: { status: 'completed', output: [] } }), false],
    ['openai-chat', frame({ error: { message: 'fixture error' } }), true],
  ] as const) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(text + '\n\n')); },
      cancel() { cancelled = true; },
    });
    const pending = readSseResponse(new Response(body), protocol);
    if (fails) await assert.rejects(pending, /fixture error/);
    else await pending;
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});

test('adapter retries premature EOF and returns only the complete attempt', async t => {
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    calls++;
    res.end(calls !== 2 ? chatDelta : frame({ choices: [{ delta: { content: 'complete' }, finish_reason: 'stop' }] }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', apiKey: 'fixture-key', baseUrl: `http://127.0.0.1:${address.port}` } }, {
    maxRetries: 1, retryBaseDelayMs: 1, maxRetryDelayMs: 1,
  });
  const retries: unknown[] = [];
  const result = await adapter.complete({ model: 'm', messages: [], capabilities: [], onRetry: event => { retries.push(event); } });
  assert.equal(calls, 2);
  assert.equal(retries.length, 1);
  assert.equal(result.attempts, 2);
  assert.equal(result.message.content, 'complete');
  await assert.rejects(adapter.complete({ model: 'm', messages: [], capabilities: [] }),
    (error: unknown) => error instanceof ModelRequestError && error.kind === 'connection' && error.retryable && error.attempts === 2);
  assert.equal(calls, 4, 'premature EOF retries stop at the configured limit');
});
