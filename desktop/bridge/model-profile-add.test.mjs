import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build } from '../tests/helpers/bundle.mjs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const compiled = await build({
  entryPoints: ['desktop/src/components/model-form/ProfileListView.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  jsx: 'automatic',
  platform: 'node',
  external: ['react', 'react-dom', 'react-dom/server'],
});
const bundle = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), bundle, bundle.exports);
const { ProfileListView } = bundle.exports;

const props = {
  globalModelsDir: '~/.clawminions/models',
  projectModelsDir: '',
  tauriAvailable: true,
  busy: false,
  confirmDeleteId: null,
  onSwitchProfile: async () => {},
  onEditProfile: () => {},
  onDeleteProfile: async () => {},
  onConfirmDelete: () => {},
  onCreate: () => {},
};
const profile = {
  id: 'primary',
  name: 'Primary',
  source: 'global',
  filePath: '/models/primary.json',
  defaultModel: 'main',
  aliases: ['main'],
  models: { main: { model: 'example-model', protocol: 'openai-chat' } },
  ready: true,
  missingEnv: [],
  active: false,
};

function render(profiles) {
  return renderToStaticMarkup(React.createElement(ProfileListView, { ...props, profiles }));
}

test('saved profile list places add action in the first directory row', () => {
  const html = render([profile]);
  assert.match(html, /class="dir-banner-head"><div class="dir-item">.*?\+ 添加配置/s);
  assert.match(html, /class="dir-banner-head"[^]*?\+ 添加配置[^]*?class="profile-grid"/);
  assert.match(html, /Primary/);
});

test('empty list keeps its first-configuration action', () => {
  const html = render([]);
  assert.match(html, /立即添加配置/);
  assert.doesNotMatch(html, /dir-banner-head"><div class="dir-item">.*?\+ 添加配置/s);
});

test('DESKTOP reference documents add action availability', async () => {
  const doc = await readFile('docs/reference/DESKTOP.md', 'utf8');
  assert.match(doc, /`ProfileListView` 在已有配置和空列表状态都提供添加入口/);
});
