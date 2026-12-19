import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceCapabilities } from '../../src/capabilities/workspace/index.js';
import { buildProtocolRequestBody } from '../../src/adapters/llm/protocols/index.js';
import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import type { CapabilityContext, ModelAdapter, RunnerContext } from '../../src/core/types/index.js';

test('read tool projects workspace image into the next multimodal model request', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-image-read-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const png = Buffer.from('89504e470d0a1a0a0000000049454e44', 'hex');
  await writeFile(join(workspace, 'screen.png'), png);

  const read = createWorkspaceCapabilities().find(capability => capability.name === 'read')!;
  const signal = new AbortController().signal;
  const capabilityContext: CapabilityContext = {
    workspace, signal, minionId: 'm0', runtime: {} as any, emit: () => {},
  };
  const requests: Array<{ messages: RunnerContext['history']; capabilities: RunnerContext['capabilities'] }> = [];
  const adapter: ModelAdapter = {
    complete: async request => {
      requests.push({ messages: request.messages as RunnerContext['history'], capabilities: request.capabilities });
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

  const result = await new LlmRunner(adapter).run(context);
  assert.equal(result.text, 'The image is available.');
  assert.equal(requests.length, 2);
  const secondMessages = requests[1]!.messages;
  assert.ok(secondMessages.some(message => message.role === 'tool' && message.toolCallId === 'read-image'));
  const imageResult = secondMessages.find(message => message.role === 'tool' && message.toolCallId === 'read-image');
  assert.ok(imageResult?.contentParts?.some(part => part.type === 'image_url'), 'tool history retains structured image content');
  if (imageResult?.contentParts?.[1]?.type === 'image_url') {
    assert.equal(imageResult.contentParts[1].image_url.url, `data:image/png;base64,${png.toString('base64')}`);
  }
  const request = { model: 'fixture', messages: secondMessages, capabilities: [] };
  const toWire = new Map([['read', 'read']]);
  const chat = buildProtocolRequestBody('openai-chat', { model: 'fixture' }, request, toWire, 0, false) as any;
  const chatImage = chat.messages.find((message: any) => Array.isArray(message.content) && message.content.some((part: any) => part.type === 'image_url'));
  assert.ok(chatImage, 'OpenAI Chat receives image content after its tool response');
  const responses = buildProtocolRequestBody('openai-responses', { model: 'fixture' }, request, toWire, 0, false) as any;
  assert.ok(responses.input.some((message: any) => message.role === 'user' && Array.isArray(message.content) && message.content.some((part: any) => part.type === 'input_image')));
  const anthropic = buildProtocolRequestBody('anthropic-messages', { model: 'fixture' }, request, toWire, 0, false) as any;
  assert.ok(anthropic.messages.some((message: any) => message.role === 'user' && message.content?.some((part: any) => part.type === 'image')));
  const gemini = buildProtocolRequestBody('google-gemini', { model: 'fixture' }, request, toWire, 0, false) as any;
  assert.ok(gemini.contents.some((turn: any) => turn.role === 'user' && turn.parts?.some((part: any) => part.inlineData?.mimeType === 'image/png')));
});
