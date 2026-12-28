import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../src/capabilities/org/index.js';
import { Runtime } from '../../src/core/runtime/index.js';
import type { ChatMessage, RuntimeEvent } from '../../src/core/types/index.js';
import { fixtureRunner } from './fixture-runner.js';

test('peers can forward a draft and finish quietly before a targeted user follow-up', async () => {
  const draft = 'First line.\n  第二行。';
  const call = (id: string, name: string, args: object): ChatMessage => ({
    role: 'assistant', content: null, toolCalls: [{ id, name, arguments: JSON.stringify(args) }],
  });
  const replies: ChatMessage[] = [
    call('launch', 'spawn_team', { stepBack: true, members: [
      { name: 'writer', model: 'm', instructions: 'Send a note to reader' },
      { name: 'reader', model: 'm', instructions: 'Keep the note', start: 'standby' },
    ] }),
    { role: 'assistant', content: draft },
    call('forward', 'send', { to: 'reader', useDraft: true, sleep: true }),
    call('quiet', 'sleep', {}),
    call('answer', 'send', { to: 'user', content: 'Received.', sleep: true }),
  ];
  const events: RuntimeEvent[] = [], requests: ChatMessage[][] = [];
  const runtime = new Runtime({
    workspace: '.', capabilities: createOrgCapabilities(), defaultSend: true, limits: { maxTurns: 6 },
    telemetry: { emit: event => events.push(event) },
    runner: fixtureRunner({ async complete({ messages }) {
      const message = replies[requests.length];
      requests.push(messages);
      assert.ok(message, 'unexpected model request');
      return { message, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
    } }),
  });
  await runtime.start({ name: 'lead', model: 'm', instructions: 'Launch peers',
    capabilities: [{ name: 'spawn_team', delegable: false }] });

  const first = await runtime.run();
  assert.equal(first.status, 'completed', first.reason);
  assert.equal(first.output, undefined);
  assert.deepEqual(runtime.getUserMessages(), []);
  assert.equal(requests.length, 4);
  const writer = runtime.get('writer'), reader = runtime.get('reader');
  assert.match(requests[2]!.at(-1)?.content ?? '', /useDraft/);
  assert.ok(!writer.history.some(m => m.content?.includes('useDraft')));
  assert.deepEqual(events.filter(e => e.type === 'mailbox.send' && e.minionId === writer.id)
    .map(e => [e.data?.to, e.data?.content]), [[reader.id, draft]]);
  assert.ok(requests[3]!.some(m => m.source?.from === writer.id && m.content?.includes(draft)));
  assert.ok(!reader.contacts?.includes('user'));

  const question = 'Did you get it?';
  const followUp = await runtime.continueRun(question, { targetId: reader.id });
  assert.equal(followUp.status, 'completed', followUp.reason);
  assert.equal(followUp.output, 'Received.');
  assert.ok(requests[4]!.some(m => m.source?.from === 'user' && m.content?.includes(question)));
  assert.deepEqual(events.filter(e => e.type === 'minion.wake').map(e => e.minionId),
    [runtime.rootId, writer.id, reader.id, reader.id]);
  assert.deepEqual(events.filter(e => e.type === 'user.message').map(e => [e.minionId, e.data?.content]),
    [[reader.id, 'Received.']]);
});
