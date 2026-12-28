import assert from 'node:assert/strict';
import test from 'node:test';
import { createOrgCapabilities } from '../../../src/capabilities/org/index.js';
import type { CapabilityContext } from '../../../src/core/types/index.js';

test('hire rejects dormant individual seeds and invalid grants before preloading', async () => {
  const hire = createOrgCapabilities().find(c => c.name === 'hire')!;
  const call = (extra: object) => hire.execute({
    members: [{ name: 'member', model: 'm', instructions: 'task', seedFiles: ['missing'], ...extra }],
  }, {} as CapabilityContext);
  await assert.rejects(call({ start: 'standby' }), /standby.*seedFiles/);
  await assert.rejects(call({ capabilities: [null] }), /capabilities/);
  await assert.rejects(call({ capabilities: [{ name: '  ' }] }), /name/);
  await assert.rejects(call({ capabilities: [{ name: 'read', delegable: 'false' }] }), /delegable/);
  await assert.rejects(call({ capabilities: [{ name: 'read', deferred: 1 }] }), /deferred/);
});

test('configure merges duplicate grants while preserving bundle expansion and existing delegation', async () => {
  const configure = createOrgCapabilities().find(c => c.name === 'configure')!;
  const member = { name: 'worker', id: '1', capabilities: [{ name: 'read', delegable: true, deferred: true }] };
  let patch: unknown;
  const ctx = { runtime: {
    get: () => member, list: () => [member],
    configure: (_actor: string, _target: string, updates: unknown) => { patch = updates; return member; },
  } } as unknown as CapabilityContext;
  await assert.rejects(configure.execute({ member: 'worker', patch: { addCapabilities: [null] } }, ctx), /capabilities/);
  await configure.execute({ member: 'worker', patch: { addCapabilities: ['read', 'bundle:extra'] } }, ctx);
  assert.deepEqual(patch, { capabilities: [{ name: 'read', delegable: true }, { name: 'bundle:extra', delegable: false }] });
});
