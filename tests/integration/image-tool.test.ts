import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAttachmentStore } from '../../src/adapters/attachments/index.js';
import { OpenAIAdapter } from '../../src/adapters/llm/index.js';
import { ANTHROPIC_MAX_BASE64_BYTES, buildProtocolRequestBody } from '../../src/adapters/llm/protocols/index.js';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { createWorkspaceCapabilities } from '../../src/capabilities/workspace/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import {
  LlmRunner,
  WIRE_MAX_ACTIVE_IMAGES,
  attachStepContext,
  compactWireHistory,
} from '../../src/runners/llm-loop/index.js';
import { compactPrefix, messageTokens, planCompact } from '../../src/runners/llm-loop/compact.js';
import type {
  AttachmentRef,
  CapabilityContext,
  ChatMessage,
  ModelAdapter,
  RunnerContext,
  RuntimeEvent,
} from '../../src/core/types/index.js';

function makePng(width = 64, height = 32): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from('89504e470d0a1a0a', 'hex').copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

test('read tool emits lazy image_ref in persisted history and hydrates to image_url on wire across all 4 protocols', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-image-read-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const png = makePng(120, 80);
  await writeFile(join(workspace, 'screen.png'), png);

  const store = createAttachmentStore(workspace);
  const read = createWorkspaceCapabilities({ attachments: store }).find(capability => capability.name === 'read')!;
  const signal = new AbortController().signal;
  const capabilityContext: CapabilityContext = {
    workspace, signal, minionId: 'm0', runtime: {} as any, emit: () => {},
  };
  const requests: Array<{ messages: ChatMessage[]; capabilities: RunnerContext['capabilities'] }> = [];
  const adapter: ModelAdapter = {
    complete: async request => {
      requests.push({ messages: structuredClone(request.messages), capabilities: request.capabilities });
      if (requests.length === 1) {
        return { message: { role: 'assistant', content: null, toolCalls: [{ id: 'read-image', name: 'read', arguments: '{"path":"screen.png"}' }] } };
      }
      return { message: { role: 'assistant', content: 'The image is available.' } };
    },
  };
  const context: RunnerContext = {
    minion: { id: 'm0', name: 'root', instructions: 'Inspect files', model: 'fixture', capabilities: [{ name: 'read', delegable: true }], status: 'running', history: [] },
    messages: [{ id: 'user-1', from: 'user', to: 'm0', content: 'Inspect screen.png', timestamp: new Date().toISOString() }],
    history: [],
    capabilities: [{ name: 'read', description: read.description, parameters: read.parameters }],
    workspace, signal,
    invoke: (name, args) => {
      assert.equal(name, 'read');
      return read.execute(args, capabilityContext);
    },
    emit: () => {},
  };

  const result = await new LlmRunner(adapter, { maxSteps: 2, attachments: store }).run(context);
  assert.equal(result.text, 'The image is available.');
  assert.equal(result.yieldReason, 'max_steps', 'a text-only observation is not sleep');
  assert.equal(requests.length, 2);

  // Persisted history MUST store only lazy image_ref (zero base64)!
  const persistedTool = result.history?.find(m => m.role === 'tool' && m.toolCallId === 'read-image');
  assert.ok(persistedTool?.contentParts?.some(p => p.type === 'image_ref'), 'persisted history keeps image_ref');
  assert.ok(!JSON.stringify(result.history).includes('data:image/png;base64,'), 'persisted history contains zero base64');

  // Wire request to model MUST have hydrated image_url
  const secondMessages = requests[1]!.messages;
  const wireTool = secondMessages.find(message => message.role === 'tool' && message.toolCallId === 'read-image');
  assert.ok(wireTool?.contentParts?.some(part => part.type === 'image_url'), 'wire messages receive hydrated image_url');
  if (wireTool?.contentParts?.[1]?.type === 'image_url') {
    assert.equal(wireTool.contentParts[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);
  }

  // Verify each of the 4 protocol serializers handles tool-result media natively/cleanly:
  const request = { model: 'fixture', messages: secondMessages, capabilities: [] };
  const toWire = new Map([['read', 'read']]);

  // 1. OpenAI Chat: projects tool media into synthetic follow-up user turn
  const chat = buildProtocolRequestBody('openai-chat', { model: 'fixture' }, request, toWire, 0, false) as any;
  const chatTool = chat.messages.find((m: any) => m.role === 'tool');
  assert.equal(typeof chatTool.content, 'string', 'OpenAI Chat tool result stays plain string');
  const chatImage = chat.messages.find((m: any) => m.role === 'user' && Array.isArray(m.content) && m.content.some((part: any) => part.type === 'image_url'));
  assert.ok(chatImage, 'OpenAI Chat receives synthetic user turn with image_url');

  // 2. OpenAI Responses: emits native function_call_output.output array with input_text + input_image (no synthetic user turn)
  const responses = buildProtocolRequestBody('openai-responses', { model: 'fixture' }, request, toWire, 0, false) as any;
  const fnOut = responses.input.find((item: any) => item.type === 'function_call_output');
  assert.ok(Array.isArray(fnOut?.output), 'Responses emits native multimodal function_call_output array');
  assert.ok(fnOut.output.some((p: any) => p.type === 'input_image'), 'Responses function_call_output contains input_image');
  assert.equal(responses.input.filter((item: any) => item.role === 'user').length, 1, 'Responses does not inject synthetic user turn');

  // 3. Anthropic Messages: emits native tool_result.content array with text + image blocks
  const anthropic = buildProtocolRequestBody('anthropic-messages', { model: 'fixture' }, request, toWire, 0, false) as any;
  const anthToolUser = anthropic.messages.find((m: any) => m.role === 'user' && m.content.some((b: any) => b.type === 'tool_result'));
  const toolResultBlock = anthToolUser.content.find((b: any) => b.type === 'tool_result');
  assert.ok(Array.isArray(toolResultBlock.content), 'Anthropic emits native tool_result.content block array');
  assert.ok(toolResultBlock.content.some((b: any) => b.type === 'image' && b.source.type === 'base64'), 'Anthropic tool_result contains native base64 image block');

  // Anthropic is_error fallback + ~4.5 MiB base64 ceiling guard
  const errReq = {
    model: 'fixture',
    capabilities: [],
    messages: [
      ...secondMessages.slice(0, -1),
      { ...wireTool!, providerData: { isError: true } },
    ],
  };
  const anthErr = buildProtocolRequestBody('anthropic-messages', { model: 'fixture' }, errReq, toWire, 0, false) as any;
  const errBlock = anthErr.messages.at(-1).content.find((b: any) => b.type === 'tool_result');
  assert.equal(errBlock.is_error, true);
  assert.equal(typeof errBlock.content, 'string', 'Anthropic is_error tool_result falls back to plain string');

  const atLimit = `data:image/png;base64,${'A'.repeat(ANTHROPIC_MAX_BASE64_BYTES)}`;
  const mixed = buildProtocolRequestBody('anthropic-messages', { model: 'fixture' }, {
    model: 'fixture', capabilities: [],
    messages: [{ role: 'user', content: 'images', contentParts: [
      { type: 'image_url', image_url: { url: `${atLimit}AAAA` } },
      { type: 'image_url', image_url: { url: atLimit } },
    ] }],
  }, toWire, 0, false) as any;
  assert.match(mixed.messages[0].content[0].text, /Image omitted: .*base64.*4\.5 MiB.*Anthropic/);
  assert.equal(mixed.messages[0].content[1].source.data.length, ANTHROPIC_MAX_BASE64_BYTES);

  // 4. Google Gemini: keeps functionResponse in its own user turn without merging inlineData into the same parts[] block
  const gemini = buildProtocolRequestBody('google-gemini', { model: 'fixture-3' }, request, toWire, 0, false) as any;
  const fnTurnIdx = gemini.contents.findIndex((turn: any) => turn.parts?.some((p: any) => p.functionResponse));
  assert.ok(fnTurnIdx >= 0, 'Gemini emits functionResponse turn');
  assert.ok(!gemini.contents[fnTurnIdx].parts.some((p: any) => p.inlineData), 'Gemini never merges inlineData into functionResponse turn');
  const mediaTurn = gemini.contents[fnTurnIdx + 1];
  assert.equal(mediaTurn?.role, 'user');
  assert.ok(mediaTurn?.parts?.some((p: any) => p.inlineData?.mimeType === 'image/png'), 'Gemini emits separate media turn after functionResponse');

  // Gemini fileData URI safety: allows https:// and gs://, degrades invalid local URIs safely
  const geminiUriCheck = buildProtocolRequestBody('google-gemini', { model: 'fixture-3' }, {
    model: 'fixture-3',
    capabilities: [],
    messages: [{
      role: 'user',
      content: 'uris',
      contentParts: [
        { type: 'image_url', image_url: { url: 'gs://bucket/chart.png' } },
        { type: 'image_url', image_url: { url: 'file:///etc/passwd' } },
      ],
    }],
  }, toWire, 0, false) as any;
  assert.deepEqual(geminiUriCheck.contents[0].parts[0], { fileData: { fileUri: 'gs://bucket/chart.png' } });
  assert.match(geminiUriCheck.contents[0].parts[1].text, /Unsupported Gemini image URI/);
});

test('universal lazy attachment references: user & peer messages emit zero base64 in events/history and degrade gracefully if missing', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-lazy-att-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const png = makePng(200, 100);
  await writeFile(join(workspace, 'diagram.png'), png);

  const store = createAttachmentStore(workspace);
  const staged = await store.stageBytes(makePng(40, 40), { name: 'paste.png', caption: 'login error' });
  const pastedHandle = `att:${staged.sha256.slice(0, 16)}`;
  const wsTools = createWorkspaceCapabilities({ attachments: store });
  const orgTools = createOrgCapabilities(undefined, { attachments: store });
  const events: RuntimeEvent[] = [];
  const wirePerActor = new Map<string, ChatMessage[][]>();

  const adapter: ModelAdapter = {
    async complete(req) {
      const sys = req.messages[0]?.content ?? '';
      const actor = sys.includes('Current actor: worker') ? 'worker' : 'lead';
      const list = wirePerActor.get(actor) ?? [];
      list.push(structuredClone(req.messages));
      wirePerActor.set(actor, list);

      if (actor === 'lead') {
        if (list.length === 1) {
          // Step 1 on lead: must NOT have eager image_url pixels; only [Attachments] text lines!
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                {
                  id: 'sp1',
                  name: 'hire',
                  arguments: JSON.stringify({ members: [{
                    name: 'worker',
                    model: 'm',
                    instructions: 'inspect forwarded images',
                    capabilities: ['read', 'send', 'sleep'],
                    start: 'standby',
                  }] }),
                },
              ],
            },
          };
        }
        if (list.length === 2) {
          return {
            message: {
              role: 'assistant',
              content: null,
              toolCalls: [
                {
                  id: 's1',
                  name: 'send',
                  arguments: JSON.stringify({
                    to: 'worker',
                    content: 'Check both images',
                    attachments: ['diagram.png', pastedHandle, staged.uri],
                  }),
                },
                { id: 'w1', name: 'wait', arguments: JSON.stringify({ members: ['worker'] }) },
              ],
            },
          };
        }
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'fin', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Verified!' }) }, { id: 'sleep', name: 'sleep', arguments: '{}' }],
          },
        };
      }

      // The workspace file changes after delivery and before the first read.
      if (list.length === 1) {
        const handles = req.messages[1]?.content?.match(/att:[0-9a-f]{16}/g) ?? [];
        assert.equal(handles.length, 2);
        await writeFile(join(workspace, 'diagram.png'), makePng(350, 160));
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'wr1', name: 'read', arguments: JSON.stringify({ path: handles[0] }) },
              { id: 'wr2', name: 'read', arguments: JSON.stringify({ path: handles[1] }) },
            ],
          },
        };
      }
      if (list.length === 2) {
        return { message: { role: 'assistant', content: 'Inspected both images.', toolCalls: [{ id: 'sleep-worker', name: 'sleep', arguments: '{}' }] } };
      }
      throw new Error('Unexpected model request after image worker slept');
    },
  };

  let persistedSnapshot: unknown;
  const runtime = new Runtime({
    workspace,
    capabilities: [...wsTools, ...orgTools],
    runner: new LlmRunner(adapter, { maxSteps: 8, attachments: store }),
    telemetry: { emit: e => events.push(e), flush: async () => {} },
    persistState: state => { persistedSnapshot = state; },
  });

  await runtime.start(
    {
      name: 'lead',
      model: 'm',
      instructions: 'Delegate image inspection',
      capabilities: [...wsTools, ...orgTools].map(c => ({ name: c.name, delegable: true })),
      initialMessage: 'Here is a pasted screenshot',
    },
    { attachments: [staged] },
  );
  const res = await runtime.run();
  assert.equal(res.status, 'completed');
  assert.equal(res.output, 'Verified!');
  assert.equal(wirePerActor.get('worker')?.length, 2);

  // The incoming handle appears once. Forwarding keeps name and caption without eagerly loading pixels.
  const leadStep1User = wirePerActor.get('lead')![0]![1]!;
  assert.match(leadStep1User.content ?? '', /\[Attachments\] read/);
  assert.ok(leadStep1User.content?.includes(pastedHandle));
  assert.doesNotMatch(leadStep1User.content ?? '', /attachment:\/\//);
  assert.equal(leadStep1User.contentParts, undefined);
  const workerStep1User = wirePerActor.get('worker')![0]![1]!;
  assert.match(workerStep1User.content ?? '', /att:[0-9a-f]{16} "diagram\.png" \(image\/png, 200x100/);
  assert.match(workerStep1User.content ?? '', /"paste\.png" .*"login error"/);
  assert.equal(workerStep1User.content?.split(pastedHandle).length, 2);
  assert.equal(workerStep1User.contentParts, undefined);

  // 3. Worker step 2 hydrated both reads on wire
  const workerStep2Tools = wirePerActor.get('worker')![1]!.filter(m => m.role === 'tool');
  assert.equal(workerStep2Tools.length, 2);
  assert.ok(workerStep2Tools.every(tMsg => tMsg.contentParts?.some(p => p.type === 'image_url')));

  const part = workerStep2Tools[0]?.contentParts?.find(p => p.type === 'image_url');
  assert.equal(part?.image_url.url, `data:image/png;base64,${png.toString('base64')}`);

  // 4. ZERO base64 anywhere in telemetry events or state.json snapshot!
  assert.ok(!JSON.stringify(events).includes('base64,'), 'events.jsonl must contain zero base64');
  assert.ok(!JSON.stringify(persistedSnapshot).includes('base64,'), 'state.json must contain zero base64');

  // 5. Missing file during wire hydration degrades cleanly to [Unavailable image attachment: <uri>] without crashing
  await unlink(join(workspace, 'diagram.png'));
  const uncachedStore = createAttachmentStore(workspace);
  const missingRef: AttachmentRef = {
    id: 'missing.png',
    kind: 'workspace',
    uri: 'diagram.png',
    mime: 'image/png',
    bytes: png.length,
    sha256: '0'.repeat(64),
  };
  let capturedWire: ChatMessage[] = [];
  const fallbackRunner = new LlmRunner({
    complete: async req => {
      capturedWire = req.messages;
      return { message: { role: 'assistant', content: 'handled missing image' } };
    },
  }, { maxSteps: 1, attachments: uncachedStore });
  const fallbackRes = await fallbackRunner.run({
    minion: { id: 'm1', name: 'm1', model: 'm', instructions: 'work', capabilities: [], status: 'running', history: [] },
    history: [
      { role: 'user', content: 'start', source: { id: 'u1', from: 'user' } },
      { role: 'assistant', content: null, toolCalls: [{ id: 'tc1', name: 'read', arguments: '{"path":"diagram.png"}' }] },
      { role: 'tool', toolCallId: 'tc1', content: 'Image read', contentParts: [{ type: 'image_ref', ref: missingRef }] },
    ],
    messages: [{ id: 'u2', from: 'user', to: 'm1', content: 'continue', timestamp: new Date().toISOString() }],
    capabilities: [],
    workspace,
    signal: new AbortController().signal,
    invoke: async () => ({}),
    emit: () => {},
  });
  assert.equal(fallbackRes.error, undefined);
  assert.equal(fallbackRes.text, 'handled missing image');
  assert.equal(fallbackRes.yieldReason, 'max_steps');
  const degradedTool = capturedWire.find(m => m.role === 'tool' && m.toolCallId === 'tc1');
  assert.deepEqual(degradedTool?.contentParts, [{ type: 'text', text: '[Unavailable image attachment: diagram.png]' }]);
});

test('Anthropic omits only the oversized tool image on every HTTP request and keeps its persisted reference', async () => {
  const large: AttachmentRef = {
    kind: 'workspace', id: 'large.png', uri: 'large.png', mime: 'image/png',
    bytes: (ANTHROPIC_MAX_BASE64_BYTES / 4 + 1) * 3, sha256: 'a'.repeat(64),
  };
  const history: ChatMessage[] = [
    { role: 'user', content: 'inspect' },
    { role: 'assistant', content: null, toolCalls: [{ id: 'read', name: 'read', arguments: '{"path":"large.png"}' }] },
    { role: 'tool', toolCallId: 'read', content: 'summary', contentParts: [
      { type: 'text', text: 'large.png' },
      { type: 'image_ref', ref: large },
      { type: 'image_ref', ref: { ...large, id: 'small.png', uri: 'small.png', bytes: 3, sha256: 'b'.repeat(64) } },
    ] },
  ];
  const bodies: string[] = [];
  const adapter = new OpenAIAdapter({ m: { protocol: 'anthropic-messages', model: 'fixture', stream: false } }, {
    fetch: async (_url, init) => {
      bodies.push(String(init?.body));
      return Response.json({ stop_reason: bodies.length === 1 ? 'pause_turn' : 'end_turn', content: [{ type: 'text', text: 'ok' }] });
    },
  });
  const largeUrl = `data:image/png;base64,${'A'.repeat(ANTHROPIC_MAX_BASE64_BYTES + 4)}`;
  const result = await new LlmRunner(adapter, {
    maxSteps: 2,
    attachments: {
      inspect: async () => undefined,
      toDataUrl: async ref => ref.uri === large.uri ? largeUrl : 'data:image/png;base64,QUJD',
    },
  }).run({
    minion: { id: 'm0', name: 'worker', model: 'm', instructions: 'inspect', status: 'running', capabilities: [], history },
    messages: [], history, workspace: '.', capabilities: [], signal: new AbortController().signal,
    invoke: async () => ({}), emit: () => {},
  });
  assert.equal(result.error, undefined);
  assert.equal(bodies.length, 2);
  for (const wire of bodies) {
    assert.ok(wire.length < ANTHROPIC_MAX_BASE64_BYTES);
    assert.match(wire, /large\.png.*Image omitted: .*base64.*4\.5 MiB.*Anthropic/);
    assert.match(wire, /QUJD/);
  }
  assert.deepEqual(result.history?.[2]?.contentParts?.[1], { type: 'image_ref', ref: large });
  assert.doesNotMatch(JSON.stringify(result.history), /Image omitted|base64,/);
});

test('wire media window folding, attachStepContext deduplication, and planCompact over image_ref history', async () => {
  const makeRef = (idx: number): AttachmentRef => ({
    id: `img-${idx}.png`,
    kind: 'workspace',
    uri: `shots/img-${idx}.png`,
    mime: 'image/png',
    bytes: 4096,
    sha256: String(idx).padStart(64, '0'),
    width: 640,
    height: 480,
  });

  // 1. Wire media window folding retains the latest WIRE_MAX_ACTIVE_IMAGES (6) images and degrades older ones to text with URI
  const history: ChatMessage[] = [{ role: 'user', content: 'inspect 8 screenshots', source: { id: 'u0', from: 'user' } }];
  for (let i = 1; i <= 8; i++) {
    history.push(
      { role: 'assistant', content: null, toolCalls: [{ id: `c${i}`, name: 'read', arguments: `{"path":"shots/img-${i}.png"}` }] },
      {
        role: 'tool',
        toolCallId: `c${i}`,
        content: `Image read from shots/img-${i}.png`,
        contentParts: [
          { type: 'text', text: `Image content ${i}` },
          { type: 'image_ref', ref: makeRef(i) },
        ],
      },
    );
  }

  const folded = compactWireHistory(history);
  const activeRefs: string[] = [];
  const degradedNotes: string[] = [];
  for (const m of folded) {
    for (const p of m.contentParts ?? []) {
      if (p.type === 'image_ref') activeRefs.push(p.ref.uri);
      else if (p.type === 'text' && p.text.includes('[Image folded:')) degradedNotes.push(p.text);
    }
  }
  assert.equal(activeRefs.length, WIRE_MAX_ACTIVE_IMAGES);
  assert.deepEqual(activeRefs, [
    'shots/img-3.png',
    'shots/img-4.png',
    'shots/img-5.png',
    'shots/img-6.png',
    'shots/img-7.png',
    'shots/img-8.png',
  ]);
  assert.equal(degradedNotes.length, 2);
  assert.match(degradedNotes[0]!, /shots\/img-1\.png \(640x480\); read with force:true/);
  assert.match(degradedNotes[1]!, /shots\/img-2\.png \(640x480\); read with force:true/);
  assert.doesNotMatch(degradedNotes.join(' '), /inspected|again/);

  const sha256 = 'b'.repeat(64);
  const staged: AttachmentRef = { ...makeRef(1), id: `${sha256}.png`, kind: 'staged', uri: `attachment://${sha256}.png`, sha256 };
  const media: ChatMessage[] = [{ role: 'user', content: 'image', contentParts: [
    { type: 'image_ref', ref: staged },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
  ] }];
  const denied = compactWireHistory(media, 0, { aggressive: true, keepRecent: 0, canRead: false });
  assert.deepEqual(denied[0]?.contentParts, [
    { type: 'text', text: '[Image folded: att:bbbbbbbbbbbbbbbb (640x480)]' },
    { type: 'text', text: '[Image folded]' },
  ]);
  assert.deepEqual(media[0]?.contentParts?.[0], { type: 'image_ref', ref: staged });
  assert.doesNotMatch(JSON.stringify(compactWireHistory(media, undefined, { maxActiveImages: 0, canRead: false })), /read|force:true|inspected|base64/);

  // Within budget (<= 6 images and below char threshold): returns exact history reference untouched (preserving KV prefix cache)
  const smallHistory = history.slice(0, 1 + 6 * 2);
  assert.equal(compactWireHistory(smallHistory), smallHistory);

  // 2. attachStepContext replaces rather than duplicates [Runtime status] when contentParts are present
  const toolWithParts: ChatMessage[] = [{
    role: 'tool',
    toolCallId: 'c1',
    content: 'Image read',
    contentParts: [
      { type: 'text', text: 'Image content' },
      { type: 'image_ref', ref: makeRef(1) },
    ],
  }];
  const once = attachStepContext(toolWithParts, 'Live teammates: a');
  const twice = attachStepContext(once, 'Live teammates: b');
  const tail = twice[0]!;
  assert.equal((tail.content?.match(/\[Runtime status\]/g) ?? []).length, 1);
  assert.match(tail.content ?? '', /Live teammates: b/);
  const statusParts = tail.contentParts?.filter(p => p.type === 'text' && p.text.includes('[Runtime status]')) ?? [];
  assert.equal(statusParts.length, 1);
  assert.equal(statusParts[0]?.type === 'text' ? statusParts[0].text : '', '\n\n[Runtime status]\nLive teammates: b');

  // 3. planCompact compacts past image_ref tool groups instead of breaking early, preserving URIs in the summary input
  const longHistory: ChatMessage[] = [
    {
      role: 'user',
      content: 'Initial user visual request',
      source: { id: 'u-pin', from: 'user' },
      contentParts: [
        { type: 'text', text: 'Initial user visual request' },
        { type: 'image_ref', ref: makeRef(0) },
      ],
    },
    ...history.slice(1),
    { role: 'assistant', content: 'Latest observation ' + 'x'.repeat(300) },
  ];
  assert.ok(messageTokens(longHistory) > 8 * 1024, 'image_ref parts contribute token weight');
  const plan = planCompact(longHistory, undefined, 16_000, { force: true });
  assert.ok(plan, 'planCompact must succeed across image_ref messages');
  assert.ok(plan.end >= 17, `expected plan.end to advance past image tool turns, got ${plan.end}`);
  const summaryPrompt = plan.messages[1]!.content ?? '';
  assert.match(summaryPrompt, /shots\/img-1\.png/);
  assert.match(summaryPrompt, /640x480/);
  assert.ok(!summaryPrompt.includes('base64,'));

  const committed = plan.commit('Summarized screenshots shots/img-1.png..shots/img-8.png.');
  const prefix = compactPrefix(longHistory, committed);
  assert.equal(prefix[0]!.contentParts, undefined, 'compactPrefix strips raw image parts from pinned prefix messages');
  assert.match(prefix[0]!.content ?? '', /shots\/img-0\.png/);
});
