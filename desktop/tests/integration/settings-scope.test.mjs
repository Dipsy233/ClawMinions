import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createWorkspaceHost } from '../../bridge/workspaces/workspace-host.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';

test('profile RPC without SDK file helpers copies layers and publishes the reloaded selection before replying', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-profile-copy-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const globalDir = join(workspace, 'global');
  const source = join(globalDir, 'models', 'source.jsonc');
  const target = join(workspace, '.clawminions', 'models', 'copy.json');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await writeFile(source, JSON.stringify({ apiKey: 'fixture', models: { main: { apiKey: 'alias' } } }));
  const events = [];
  const profiles = [];
  const handle = createBridgeRpcHandler({
    bridge: {
      workspace,
      listModelProfiles: () => profiles,
      reloadResources: () => events.push('reload'),
      switchModelProfile(id, { scope }) {
        events.push('switch');
        profiles.push({ id, source: scope, active: true });
      },
    },
    claw: { getGlobalClawDir: () => globalDir },
    getLan: () => null,
    emitFrame: frame => events.push(frame),
    isWorker: true,
  });
  const profile = { models: { main: { model: 'demo' }, other: { model: 'demo' } } };
  await handle({ id: 1, method: 'saveModelProfile', params: {
    scope: 'project', id: 'copy', previousScope: 'global', previousId: 'source',
    profile, keepExistingApiKey: true, activate: true,
  } });
  assert.deepEqual(events.map(item => item.type ?? item), ['reload', 'switch', 'models_updated', 'response']);
  assert.deepEqual(events[2].profiles, [{ id: 'copy', source: 'project', active: true }]);
  assert.deepEqual(events[3].result, { id: 'copy', filePath: target, profiles: events[2].profiles });
  assert.ok(existsSync(source));
  assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), {
    apiKey: 'fixture', models: { main: { model: 'demo', apiKey: 'alias' }, other: { model: 'demo' } },
  });
  assert.equal(profile.models.main.apiKey, undefined);
});

test('settings RPCs across warm workspaces isolate layers, reveal shadowed profiles and inherit subsequent global changes', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-settings-'));
  const globalDir = join(root, 'global');
  const wsA = join(root, 'A');
  const wsB = join(root, 'B');
  const model = name => ({ models: { main: { model: name } } });
  const env = process.env;
  // Child workers use the real SDK, not a stale dist or a developer's home directory.
  process.env = { ...env, USERPROFILE: root, HOME: root, CLAWMINIONS_DIR: globalDir, NODE_OPTIONS: `--import=${import.meta.resolve('tsx')}` };
  const host = createWorkspaceHost({ workspace: wsA, cliEntry: resolve('src/index.ts') });
  t.after(async () => {
    process.env = env;
    await host.stop();
    await rm(root, { force: true, recursive: true });
  });
  await mkdir(join(globalDir, 'models'), { recursive: true });
  for (const id of ['one', 'two']) await writeFile(join(globalDir, 'models', `${id}.json`), JSON.stringify(model(id)));
  await mkdir(wsA);
  await mkdir(wsB);
  const a = (await host.start()).workspaceKey;
  const b = (await host.selectWorkspace(wsB)).workspaceKey;
  const rpc = async (workspaceKey, method, params = {}) => {
    let reply;
    const handle = createBridgeRpcHandler({ bridge: host.bridge, getLan: () => null, emitFrame: frame => { reply = frame; } });
    await handle({ id: 1, method, params: { workspaceKey, ...params } });
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  };
  const project = { scope: 'project', persist: true };
  const global = { scope: 'global', persist: true };
  await rpc(a, 'updateLimitsConfig', { ...project, patch: { limits: { maxConcurrent: 2, maxTokens: 123 }, maxRetries: 5 } });
  await rpc(b, 'updateLimitsConfig', { ...global, patch: { limits: { maxConcurrent: 7, maxTokens: 10000 }, maxSteps: 14 } });
  assert.equal(host.activeWorkspaceKey, b);
  const limits = await rpc(a, 'getLimitsSettings');
  assert.equal(limits.global.limits.maxConcurrent, 7);
  assert.deepEqual(limits.project, { limits: { maxConcurrent: 2, maxTokens: 123 }, maxRetries: 5 });
  assert.equal((await rpc(a, 'getLimitsConfig')).maxSteps, 14);
  assert.equal((await rpc(a, 'getLimitsConfig')).limits.maxConcurrent, 2);
  await rpc(a, 'updateLimitsConfig', { ...project, patch: {}, unset: ['limits.maxConcurrent'] });
  const afterUnset = await rpc(a, 'getLimitsSettings');
  assert.deepEqual(afterUnset.project, { limits: { maxTokens: 123 }, maxRetries: 5 });
  assert.equal((await rpc(a, 'getLimitsConfig')).limits.maxConcurrent, 7);
  assert.equal((await rpc(a, 'getLimitsConfig')).limits.maxTokens, 123);
  assert.equal((await rpc(a, 'getLimitsConfig')).limits.warnTokens, 98);
  const inherited = await rpc(a, 'updateLimitsConfig', { ...project, patch: {}, unset: ['limits.maxTokens'] });
  assert.deepEqual((await rpc(a, 'getLimitsSettings')).project, { maxRetries: 5 });
  assert.equal(inherited.limits.maxTokens, 10000);
  assert.equal(inherited.limits.warnTokens, 8000);
  await rpc(a, 'updateLimitsConfig', { ...project, patch: { limits: { maxTokens: 1000, warnTokens: 0 } } });
  const disabled = await rpc(a, 'updateLimitsConfig', { ...project, patch: {}, unset: ['limits.maxTokens'] });
  assert.equal(disabled.limits.maxTokens, 10000);
  assert.equal(disabled.limits.warnTokens, 0, 'an explicitly disabled warning survives a cap unset');
  await assert.rejects(rpc(a, 'updateLimitsConfig', { patch: {}, unset: ['maxRetries'] }), /unset only for a persisted scoped update/);
  await assert.rejects(rpc(a, 'updateLimitsConfig', { ...project, patch: {}, unset: ['notAllowed'] }), /unset paths/);
  assert.equal((await rpc(a, 'updateLimitsConfig', { ...project, reset: true })).limits.maxConcurrent, 7);
  assert.ok(!existsSync(limits.projectFile));
  await rpc(b, 'updateLimitsConfig', { ...global, patch: { limits: { maxConcurrent: 8 } } });
  assert.equal((await host.selectWorkspace(wsA)).limits.limits.maxConcurrent, 8);
  assert.equal((await rpc(b, 'getLimitsConfig')).maxSteps, 14);

  await rpc(a, 'updateCompactConfig', { ...project, value: { enabled: false } });
  await rpc(b, 'updateCompactConfig', { ...global, value: { enabled: true, maxRequests: 12 } });
  const compact = await rpc(a, 'getCompactConfig');
  assert.deepEqual(compact.project, { enabled: false });
  assert.equal((await rpc(a, 'updateCompactConfig', { ...project, value: {} })).maxRequests, 12);
  assert.ok(!existsSync(compact.projectFile));

  const skill = { kind: 'skill', id: 'alpha' };
  await Promise.all([
    rpc(b, 'toggleResource', { ...global, ...skill, enabled: false }),
    rpc(a, 'switchModelProfile', { ...global, profileId: 'one' }),
  ]);
  assert.equal((await rpc(a, 'toggleResource', { ...project, ...skill, enabled: true })).enabled, true);
  assert.equal((await rpc(a, 'switchModelProfile', { ...project, profileId: 'one' })).id, 'one');
  assert.equal((await rpc(a, 'switchModelProfile', { ...global, profileId: 'two' })).id, 'one');
  assert.equal((await rpc(b, 'listModelProfiles')).find(p => p.active).id, 'two');
  const resources = await rpc(a, 'getResourceSettings');
  assert.equal(resources.global['skill:alpha'], false);
  assert.equal(resources.project['skill:alpha'], true);
  assert.equal((await rpc(a, 'toggleResource', { ...skill, scope: 'inherit' })).enabled, false);
  assert.equal((await rpc(a, 'getModelSettings')).project, 'one');
  assert.equal((await rpc(a, 'switchModelProfile', { scope: 'inherit' })).id, 'two');
  assert.deepEqual(JSON.parse(await readFile(resources.projectFile, 'utf8')), {});

  const copy = { ...project, id: 'two', previousId: 'two', previousScope: 'global', profile: model('local') };
  await rpc(a, 'saveModelProfile', copy);
  await assert.rejects(rpc(a, 'saveModelProfile', copy), /already exists/);
  assert.equal((await rpc(a, 'getModelProfileRaw', { ...project, id: 'two' })).raw.models.main.model, 'local');
  assert.equal((await rpc(a, 'getModelProfileRaw', { ...global, id: 'two' })).raw.models.main.model, 'two');
  await rpc(a, 'deleteModelProfile', { ...project, id: 'two' });
  await assert.rejects(rpc(a, 'deleteModelProfile', { ...project, id: 'two' }), /未找到/);
  assert.equal((await rpc(a, 'listModelProfiles')).find(p => p.active).source, 'global');
  await rpc(a, 'saveModelProfile', { ...project, id: 'special', profile: model('local'), activate: true });
  await rpc(a, 'saveModelProfile', { ...project, id: 'renamed', previousId: 'special', previousScope: 'project', profile: model('local') });
  assert.equal((await rpc(a, 'getModelSettings')).project, 'renamed');
  await rpc(a, 'deleteModelProfile', { ...project, id: 'renamed' });
  assert.equal((await rpc(a, 'getModelSettings')).project, undefined);
  assert.equal((await rpc(a, 'listModelProfiles')).find(p => p.active).id, 'two');
  await assert.rejects(rpc(a, 'updateCompactConfig', { scope: 'bad', value: {} }), /scope/);
});
