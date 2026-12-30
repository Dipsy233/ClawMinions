import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadClawEnvironment,
} from '../../src/backend/index.js';
import { openBackend } from '../../src/backend/index.js';

async function fixture(t: { after(fn: () => Promise<unknown>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-model-selection-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const globalDir = join(dir, 'global');
  const workspace = join(dir, 'workspace');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(workspace);
  await writeFile(join(globalDir, 'models', 'valid.json'), JSON.stringify({
    defaultModel: 'leader',
    models: { leader: { protocol: 'openai-chat', model: 'test-model', apiKey: 'test-key', baseUrl: 'https://example.invalid/v1' } },
  }));
  return { workspace, globalDir, env: {}, scaffold: false };
}

test('explicit model profile ID rejects typos and model aliases instead of falling back', async t => {
  const options = await fixture(t);
  for (const requestedProfileId of ['typo', 'leader']) {
    await assert.rejects(loadClawEnvironment({ ...options, requestedProfileId }), error => {
      assert.match(String(error), /Unknown model profile/);
      assert.match(String(error), /Available model profiles: valid/);
      return true;
    });
  }
});

test('explicit model profile ID rejects blank values even with a ready default', async t => {
  const options = await fixture(t);
  await assert.rejects(loadClawEnvironment({ ...options, requestedProfileId: '  ' }), /--model must name a model profile ID/);
});

test('explicit model profile ID accepts trimmed case-insensitive matches', async t => {
  const options = await fixture(t);
  const environment = await loadClawEnvironment({ ...options, requestedProfileId: ' VALID ' });
  assert.equal(environment.activeProfile?.id, 'valid');
  assert.equal(environment.activeProfile?.defaultModel, 'leader');
});

test('stale saved model selection retains automatic ready-profile fallback', async t => {
  const options = await fixture(t);
  await writeFile(join(options.globalDir, 'settings.json'), JSON.stringify({ activeModelProfile: 'removed' }));
  const environment = await loadClawEnvironment(options);
  assert.equal(environment.activeProfile?.id, 'valid');
});

test('--config and --model are rejected together before config files or plugins load', async () => {
  await assert.rejects(openBackend({
    workspace: '.', configPath: 'does-not-exist.json', model: 'valid',
    plugins: [{ name: 'must-not-load', setup: () => { throw new Error('plugin unexpectedly loaded'); } }],
  }), /--config and --model cannot be used together/);
  await assert.rejects(openBackend({ workspace: '.', model: ' ' }), /--model must name a model profile ID/);
});
