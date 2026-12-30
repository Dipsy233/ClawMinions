import test from 'node:test';
import assert from 'node:assert/strict';
import { createLanProjector } from '../../bridge/lan/lan-projector.mjs';

function projector() {
  return createLanProjector({
    bridge: { models: {} },
    claw: {},
    artifacts: { record() {}, recordFromState() {}, recordFromEvent() {} },
    getSessionId: () => 'session-1',
  });
}

test('LAN projector preserves lifecycle resume and gate transitions for shared view state', () => {
  const project = projector();
  const safe = (type, data) => project.safeEvent({ type, runId: 'run-1', minionId: 'root', data }, 'run-1');

  assert.deepEqual(safe('runtime.resume', { fromStatus: 'stopped', retryTarget: 'worker', resumedFrom: 'snapshot-1' }).data,
    { fromStatus: 'stopped', retryTarget: 'worker', resumedFrom: 'snapshot-1' });
  assert.deepEqual(safe('gate.updated', { requiredFiles: ['README.md'], forbiddenPatterns: ['TODO'], protectedPaths: ['src/core/**'], command: 'npm test', status: 'armed' }).data,
    { requiredFiles: ['README.md'], forbiddenPatterns: ['TODO'], protectedPaths: ['src/core/**'], command: 'npm test', status: 'armed' });
  assert.deepEqual(safe('gate.passed', { status: 'passed', summary: 'all checks passed', failures: [] }).data,
    { status: 'passed', summary: 'all checks passed', failures: [] });
  assert.deepEqual(safe('gate.rejected', { status: 'rejected', summary: 'fix required', failures: ['test failed'], count: 1 }).data,
    { status: 'rejected', summary: 'fix required', failures: ['test failed'], count: 1 });
});
