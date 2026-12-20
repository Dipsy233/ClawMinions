import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveSettingsPatch } from '../../src/config/settings.js';

test('saveSettingsPatch merges settings and leaves no atomic temp file behind', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-settings-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targetDir = join(root, 'nested', '.clawminions');
  await saveSettingsPatch(targetDir, { activeModelProfile: 'alpha', disabledPlugins: ['old'] });

  await saveSettingsPatch(targetDir, { disabledPlugins: ['new'], promptFile: 'prompt.txt' });
  const settings = JSON.parse(await readFile(join(targetDir, 'settings.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(settings, {
    activeModelProfile: 'alpha',
    disabledPlugins: ['new'],
    promptFile: 'prompt.txt',
  });
  assert.deepEqual(await readdir(targetDir), ['settings.json']);
});
