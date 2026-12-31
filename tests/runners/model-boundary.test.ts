import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenAIAdapter, SUPPORTED_MODEL_PROTOCOLS } from '../../src/adapters/llm/index.js';
import { LlmRunner, WIRE_MAX_ACTIVE_IMAGES } from '../../src/runners/llm-loop/index.js';
import type { ChatMessage, RunnerContext } from '../../src/core/types/index.js';

function context(invoke: RunnerContext['invoke']): RunnerContext {
  return {
    minion: { id: 'm0', name: 'worker', instructions: 'Inspect', model: 'm', capabilities: [], status: 'running', history: [] },
    messages: [{ id: 'msg', from: 'user', to: 'm0', content: 'Inspect', timestamp: new Date().toISOString() }],
    history: [], capabilities: [{ name: 'sleep', description: 'sleep', parameters: { type: 'object' } }],
    workspace: '.', signal: new AbortController().signal, invoke, emit: () => {},
  };
}

test('unsuccessful terminal states never dispatch a sleep call, even when its arguments are valid', async () => {
  const call = { type: 'function_call', call_id: 'c', name: 'sleep', arguments: '{}' };
  for (const [protocol, payload] of [
    ['openai-chat', { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: 'partial' } }] }],
    ['anthropic-messages', { stop_reason: 'tool_use', content: [{ type: 'text', text: 'partial' }] }],
    ['openai-responses', { status: 'completed', incomplete_details: { reason: 'unknown' }, output: [call] }],
    ['openai-responses', { status: 'cancelled', output: [call] }],
    ['openai-responses', { incomplete_details: { reason: 'unknown' }, output: [call] }],
    ['openai-responses', { status: 'incomplete', incomplete_details: { reason: 'unknown' }, output: [call] }],
    ['openai-responses', { status: 'completed', output: [{ ...call, status: 'incomplete' }] }],
    ['openai-responses', { status: 'completed', output: [call, { ...call, call_id: 'd', status: 'in_progress' }] }],
    ['openai-chat', { choices: [{ finish_reason: 'cancelled', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'c', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }] }],
    ['anthropic-messages', { stop_reason: 'incomplete', content: [{ type: 'tool_use', id: 'c', name: 'sleep', input: {} }] }],
    ['google-gemini', { candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL', content: { parts: [{ functionCall: { name: 'sleep', args: {} } }] } }] }],
  ] as const) {
    const adapter = new OpenAIAdapter({ m: { model: 'fixture', protocol } }, {
      fetch: async () => Response.json({ ...payload, usage: { input_tokens: 5, output_tokens: 1 } }),
    });
    let calls = 0;
    const ctx = context(async () => { calls++; return {}; });
    ctx.sleepRequested = () => calls > 0;
    const result = await new LlmRunner(adapter, { maxSteps: 1 }).run(ctx);
    assert.match(result.error ?? '', /not completed/, protocol);
    assert.equal(calls, 0, protocol);
    assert.ok(!result.sleepRequested);
    if (protocol === 'openai-responses') assert.equal(result.usage?.totalTokens, 6);
  }
});

test('provider pause text continues without prompting for delivery or ending the wake', async () => {
  const requests: string[] = [];
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', protocol: 'anthropic-messages' } }, {
    fetch: async (_url, init) => {
      requests.push(String(init?.body));
      return Response.json({ stop_reason: 'pause_turn', content: [{ type: 'text', text: 'partial' }] });
    },
  });
  const result = await new LlmRunner(adapter, { maxSteps: 2 }).run(context(async () => ({})));
  assert.equal(result.yieldReason, 'max_steps');
  assert.equal(requests.length, 2);
  assert.doesNotMatch(requests[1]!, /Your last text was not sent/);
});

test('all wire codecs preserve degraded tool media and restrict reasoning replay to the explicit wake boundary', async () => {
  const messages: ChatMessage[] = [{ role: 'system', content: 'instructions' }, { role: 'user', content: 'old' }];
  for (const label of ['old', 'current']) {
    if (label === 'current') messages.push({ role: 'user', content: 'new wake' });
    messages.push({ role: 'assistant', content: '   ' }, {
      role: 'assistant', content: 'checking', reasoningContent: `${label}-thought`,
      toolCalls: [{ id: label, name: 'read', arguments: '{}', thoughtSignature: `${label}-call-signature` }],
      providerData: {
        protocol: '',
        reasoningItems: [{ type: 'reasoning', encrypted_content: `${label}-thought` }],
        thinkingBlocks: [{ type: 'thinking', thinking: `${label}-thought`, signature: `${label}-signature` }],
        thoughtParts: [{ thought: true, text: `${label}-thought` }], textSignature: `${label}-text-signature`,
      },
    }, {
      role: 'tool', toolCallId: label, content: 'summary', contentParts: [
        { type: 'text', text: 'metadata' }, { type: 'text', text: label === 'old' ? '[Image folded: uri]' : '[Unavailable image attachment: uri]' },
      ],
    });
  }
  messages.at(-1)!.contentParts!.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } });
  messages.push({ role: 'user', content: 'drained mail' });
  for (const protocol of SUPPORTED_MODEL_PROTOCOLS) {
    for (const message of messages) if (message.providerData) message.providerData.protocol = protocol;
    const saved = structuredClone(messages);
    let wire = '';
    const adapter = new OpenAIAdapter({ m: { protocol, model: 'fixture' } }, {
      fetch: async (_url, init) => { wire = String(init?.body); return new Response('fixture end', { status: 400 }); },
    });
    await assert.rejects(adapter.complete({ model: 'm', messages, capabilities: [], replayFrom: 5 }), /fixture end/);
    assert.match(wire, /Image folded: uri/, protocol);
    assert.match(wire, /Unavailable image attachment: uri/, protocol);
    assert.match(wire, /QUJD/, protocol);
    assert.match(wire, /current-thought/, protocol);
    assert.doesNotMatch(wire, /old-(?:thought|signature|text-signature|call-signature)/, protocol);
    if (protocol === 'google-gemini') assert.match(wire, /current-call-signature/);
    assert.deepEqual(messages, saved);
  }
});

test('every HTTP codec sends just one runtime status after tool media and omits read hints without permission', async () => {
  const ctx = context(async () => ({}));
  ctx.messages = [];
  ctx.budgetStatus = () => 'budget-marker';
  ctx.history = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'images', name: 'read', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'images', content: 'summary-marker',
      contentParts: Array.from({ length: WIRE_MAX_ACTIVE_IMAGES + 1 }, (_, i) => ({
        type: 'image_ref' as const,
        ref: { kind: 'workspace' as const, id: `${i}.png`, uri: `${i}.png`, mime: 'image/png', bytes: 3, sha256: 'a'.repeat(64) },
      })),
    },
  ];
  for (const protocol of SUPPORTED_MODEL_PROTOCOLS) {
    let wire = '';
    const adapter = new OpenAIAdapter({ m: { protocol, model: 'fixture' } }, {
      fetch: async (_url, init) => { wire = String(init?.body); return new Response('fixture end', { status: 400 }); },
    });
    const result = await new LlmRunner(adapter, {
      maxSteps: 1,
      attachments: { inspect: async () => undefined, toDataUrl: async () => 'data:image/png;base64,QUJD' },
    }).run(ctx);
    assert.match(result.error ?? '', /fixture end/, protocol);
    assert.match(wire, /\[Image folded: 0\.png\]/, protocol);
    assert.equal(wire.match(/QUJD/g)?.length, WIRE_MAX_ACTIVE_IMAGES, protocol);
    assert.equal(wire.match(/\[Runtime status\]/g)?.length, 1, protocol);
    assert.equal(wire.match(/budget-marker/g)?.length, 1, protocol);
    assert.ok(wire.indexOf('[Runtime status]') > wire.lastIndexOf('QUJD'), protocol);
    if (protocol === 'openai-chat' || protocol === 'google-gemini') assert.equal(wire.match(/summary-marker/g)?.length, 1, protocol);
    assert.doesNotMatch(JSON.stringify(result.history), /budget-marker|Image folded|QUJD/, protocol);
  }
});

test('Anthropic continuation after plain text or whitespace has a wire-only user tail, never assistant prefill', async () => {
  const bodies: { messages: { role: string; content: { text: string }[] }[] }[] = [];
  const adapter = new OpenAIAdapter({ m: { model: 'fixture', protocol: 'anthropic-messages' } }, {
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ stop_reason: 'end_turn', content: [{ type: 'text', text: bodies.length === 1 ? 'private note' : '   ' }] });
    },
  });
  const result = await new LlmRunner(adapter, { maxSteps: 3 }).run(context(async () => ({})));
  assert.equal(bodies.length, 3);
  for (const body of bodies.slice(1)) {
    assert.deepEqual(body.messages.map(m => m.role), ['user', 'assistant', 'user']);
    assert.equal(body.messages[1]?.content[0]?.text, 'private note');
    assert.match(body.messages.at(-1)?.content[0]?.text ?? '', /Runtime status/);
  }
  assert.equal(result.history?.filter(m => m.source?.id === 'msg').length, 1);
  assert.equal(result.history?.find(m => m.role === 'assistant')?.content, 'private note');
  assert.doesNotMatch(JSON.stringify(result.history), /Runtime status/);
});
