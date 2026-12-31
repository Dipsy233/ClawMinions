import test from 'node:test';
import assert from 'node:assert/strict';
import { LlmRunner, compactWireHistory } from '../../src/runners/llm-loop/index.js';
import type { ChatMessage, RunnerContext } from '../../src/core/types/index.js';

// Each string represents one ordered batch of lookups in a single assistant response.
async function runLookups(batches: string[], mailAfter?: number) {
  const wires: ChatMessage[][] = [];
  const invoked: string[] = [];
  const context: RunnerContext = {
    minion: { id: 'a', model: 'm', name: 'one', instructions: '', capabilities: [], status: 'running', history: [] },
    workspace: '.', signal: new AbortController().signal, history: [], emit() {},
    messages: [{ id: 'start', from: 'user', to: 'a', content: 'start', timestamp: 'now' }],
    capabilities: [{ name: 'search', description: 'search', parameters: { type: 'object' }, readOnly: true }],
    drainMessages: () => wires.length === mailAfter
      ? [{ id: 'mail', from: 'user', to: 'a', content: 'check again', timestamp: 'now' }] : [],
    invoke: async (_name, args) => {
      const pattern = String(args.pattern);
      invoked.push(pattern);
      return pattern.repeat(1500);
    },
  };
  const result = await new LlmRunner({ complete: async request => {
    const batch = batches[wires.length]!;
    wires.push(request.messages);
    const toolCalls = [...batch].map((pattern, i) => ({
      name: 'search', id: `${wires.length}-${i}`, arguments: JSON.stringify({ pattern }),
    }));
    return { message: { role: 'assistant', content: null, toolCalls }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
  } }, { maxSteps: batches.length }).run(context);
  return { wires, invoked, result };
}

test('non-adjacent rechecks execute even when unchanged read results are deduplicated on the wire', async () => {
  const { wires, invoked, result } = await runLookups([... 'ABCABCZ']);
  assert.equal(result.yieldReason, 'max_steps');
  assert.equal(invoked.join(''), 'ABCABCZ');
  const repeat = (messages: ChatMessage[]) => messages.find(m => m.toolCallId === '4-0')!.content!;
  assert.match(repeat(wires[6]!), /Identical result to 1-0/);
  assert.equal(repeat(result.history!), 'A'.repeat(1500));
});

test('stall detection compares whole adjacent batches, resetting the baseline on new mail', async () => {
  for (const [batches, expected, mailAfter] of [
    [['A', 'A', 'A', 'A', 'Z'], 4],
    [['AB', 'A', 'A', 'A', 'A', 'Z'], 5],
    [['AB', 'BA', 'BA', 'BA', 'BA', 'Z'], 5],
    [['A', 'A', 'A', 'A', 'A', 'A', 'A', 'Z'], 7, 3],
  ] as const) {
    const { wires, result } = await runLookups([...batches], mailAfter);
    assert.equal(result.yieldReason, 'stalled');
    assert.equal(wires.length, expected);
  }
});

test('text cutoff and image window fold overlapping prefixes, even within a single message', () => {
  const image = (url: string) => ({ type: 'image_url' as const, image_url: { url } });
  const history: ChatMessage[] = [
    { role: 'user', content: null, contentParts: [image('old')] },
    { role: 'user', content: null, contentParts: [image('a'), { type: 'text', text: 'label' }, image('b')] },
    { role: 'user', content: null, contentParts: [image('c')] },
  ];
  const original = structuredClone(history);
  const folded = { type: 'text', text: '[Image folded]' };
  for (const maxActiveImages of [2, 4]) {
    const wire = compactWireHistory(history, 0, { keepRecent: 2, maxActiveImages, canRead: false });
    assert.deepEqual(wire[0]!.contentParts, [folded]);
    assert.deepEqual(wire[1]!.contentParts, [maxActiveImages === 2 ? folded : image('a'), { type: 'text', text: 'label' }, image('b')]);
    assert.equal(wire[2], history[2]);
    assert.deepEqual(history, original);
  }
});

test('folded write and edit arguments describe input size, not successful execution', () => {
  for (const name of ['write', 'edit', 'workspace.write', 'workspace.edit']) {
    const text = 'payload'.repeat(500);
    const args = JSON.stringify({ path: 'target.txt', ...(name.endsWith('write') ? { content: text } : { oldText: 'before', newText: text }) });
    const history: ChatMessage[] = [
      { role: 'assistant', content: null, toolCalls: [{ name, id: 'attempt', arguments: args }] },
      { role: 'tool', toolCallId: 'attempt', content: 'Error: permission denied' },
    ];
    const wire = compactWireHistory(history, 0, { keepRecent: 0 });
    const folded = wire[0]!.toolCalls![0]!.arguments;
    assert.equal(JSON.parse(folded).path, 'target.txt');
    assert.match(folded, /\d+ chars folded/);
    assert.doesNotMatch(folded, /written|applied/);
    assert.equal(wire[1]!.content, 'Error: permission denied');
    assert.equal(history[0]!.toolCalls![0]!.arguments, args);
  }
});
