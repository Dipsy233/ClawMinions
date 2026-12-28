import assert from 'node:assert/strict';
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
  scope: 'global',
  onChangeScope: () => {},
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

function render(profiles, options = {}) {
  return renderToStaticMarkup(React.createElement(ProfileListView, { ...props, profiles, ...options }));
}

function addButtons(html) {
  return html.match(/<button\b[^>]*>[^<]*添加配置[^<]*<\/button>/g) ?? [];
}

test('saved profiles offer one enabled add action before the first entry', () => {
  const html = render([profile]);
  const buttons = addButtons(html);
  assert.equal(buttons.length, 1);
  assert.doesNotMatch(buttons[0], /\bdisabled\b/);
  assert.ok(html.indexOf(buttons[0]) < html.indexOf(profile.name));
});

test('the first-configuration action appears only after the initial load', () => {
  const loading = render([], { loading: true });
  assert.match(loading, /role="status"/);
  assert.equal(addButtons(loading).length, 0);
  const buttons = addButtons(render([]));
  assert.equal(buttons.length, 1);
  assert.doesNotMatch(buttons[0], /\bdisabled\b/);
});

test('busy state prevents duplicate creation with or without saved profiles', () => {
  for (const profiles of [[], [profile]]) {
    const buttons = addButtons(render(profiles, { busy: true }));
    assert.equal(buttons.length, 1);
    assert.match(buttons[0], /\bdisabled\b/);
  }
});
