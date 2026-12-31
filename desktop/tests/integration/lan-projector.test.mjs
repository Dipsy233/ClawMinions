import test from 'node:test';
import assert from 'node:assert/strict';
import { createLanProjector, projectLanSessionSnapshot } from '../../bridge/lan/lan-projector.mjs';
import { sanitizeFrame } from '../../bridge/lan/index.mjs';

const { safeEvent } = createLanProjector({ bridge: {}, claw: {}, getSessionId: () => 'run' });

test('LAN preserves wake and wait protocol fields only', () => {
  const cases = {
    'runtime.deadlock': { reason: 'unresolved', wakeup: 3 },
    'runtime.complete': { messageCount: 2 },
    'minion.wake': { wakeId: 1, messageCount: 2 },
    'minion.sleep': { wakeId: 1, normal: true, pending: 0, status: 'idle', retryable: false },
    'minion.wake.end': { wakeId: 2, normal: false, reason: 'waiting_on_peers', pending: 1, status: 'waiting', retryable: false },
    'mailbox.connect': { leftId: 'a', rightId: 'user' },
    'mailbox.drain': { pending: 0 },
    'user.question': { question: 'Q2', mergedQuestion: 'Q1\n\nQ2', interrupted: ['worker'] },
    'user.resume': { answer: 'ok', recipients: ['a', 'b'], resumedPeers: ['worker'] },
    'minion.wait': { pending: ['a'], targets: ['a', 'b'], reported: ['b'], mode: 'all', waitingFor: ['a'], waitTargets: ['a', 'b'], reason: 'waiting' },
    'wait.settled': { settledBy: ['b'], mode: 'any', stillActive: ['a'], reason: 'sleep' },
    'wait.failed': { failedBy: ['a'], mode: 'all', retired: false, pending: ['b'], targets: ['a', 'b'], suspended: true },
    'minion.stopped': { reason: 'stopped' },
  };
  for (const [type, data] of Object.entries(cases)) {
    const extra = type === 'user.resume' ? {} : { content: 'hidden' };
    const result = safeEvent({ type, data: { ...data, privateField: 'hidden', ...extra } });
    assert.deepEqual(result.data, data, type);
  }
});

test('LAN only allows the compact activity marker on model start and streaming deltas', () => {
  for (const type of ['model.start', 'model.delta', 'model.complete']) {
    const fields = type === 'model.delta' ? { requestId: 'r', kind: 'text', delta: 'partial' } : { requestId: 'r' };
    for (const purpose of ['compact', 'private', { hidden: 'private' }]) {
      const event = safeEvent({ type, data: { ...fields, purpose } });
      const allowed = purpose === 'compact' && type !== 'model.complete';
      assert.deepEqual(event.data, allowed ? { ...fields, purpose } : fields);
    }
  }
});

test('LAN preserves persistence errors without credential literals', () => {
  const { data } = safeEvent({ type: 'runtime.persistence_error', data: { error: 'failed: Bearer abcdefghijklmnop', apiKey: 'hidden' } });
  assert.deepEqual(data, { error: 'failed: [redacted]' });
});

test('LAN preserves user message IDs for matching their mailbox echoes', () => {
  const data = { content: 'hi', to: 'agent', messageId: 'm7' };
  assert.deepEqual(safeEvent({ type: 'user.message', data }).data, data);
});

test('snapshot and live frames retain only safe root, waiting, queue and retry fields', () => {
  const members = [
    { id: 'a', name: 'A', status: 'waiting', retryable: false },
    { id: 'b', name: 'B', status: 'failed', retryable: true },
    { id: 'c', name: 'C', status: 'retired' },
  ];
  const wait = { waitingFor: ['b'], waitTargets: ['b', 'c'], waitMode: 'all' };
  const raw = {
    status: 'running', rootId: 'b', minions: members, queuedMessages: [{ content: 'private' }],
    pendingMessages: { a: 1, b: 0, c: -1, unknown: 3 },
    waitStates: { a: { ...wait, waitingFor: ['b', 'unknown'], waitWakeIds: { b: 42 }, private: 'hidden' } },
  };
  const projected = projectLanSessionSnapshot(raw, 'run');
  assert.deepEqual(projected, {
    type: 'session_snapshot', runId: 'run', status: 'running', rootId: 'b', members,
    pendingMessages: { a: 1, b: 0 }, waitStates: { a: wait },
  });
  assert.deepEqual(sanitizeFrame(projected), projected);
  for (const rootId of [undefined, 'unknown', 'B']) {
    assert.ok(!('rootId' in projectLanSessionSnapshot({ ...raw, rootId }, 'run')));
    assert.ok(!('rootId' in sanitizeFrame({ ...projected, rootId })));
  }
  const asking = projectLanSessionSnapshot({ ...raw, status: 'waiting', askingActors: ['a', 'b', 'unknown'], question: 'private' }, 'run');
  assert.deepEqual(asking.askingActors, ['a', 'b']);
  assert.ok(!('question' in asking));
});

test('LAN forwards mailbox status and only control metadata', () => {
  const metadata = { failureNotice: true, failedMemberId: 'a', waitFailure: true, waitCompletion: false, settledBy: [], mode: 'all' };
  const data = { from: 'system', to: 'manager', messageId: 'm1', content: 'failed', recipientStatus: 'queued', pending: 1, touchedFiles: ['file.ts'] };
  const result = safeEvent({ type: 'mailbox.send', data: { ...data, metadata: { ...metadata, privateField: 'hidden' } } });
  assert.deepEqual(result.data, { ...data, metadata });
});
