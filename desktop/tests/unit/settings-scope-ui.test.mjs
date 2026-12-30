import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../helpers/bundle.mjs';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const compiled = await build({
  stdin: {
    contents: `export { SettingsScope, DEFAULT_SETTINGS_SCOPE } from './desktop/src/features/settings/SettingsScope';
      export { transport } from './desktop/src/bridge/transport';`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  format: 'cjs',
  jsx: 'automatic',
  platform: 'node',
  external: ['react', 'react-dom', 'react-dom/server'],
});
const bundle = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), bundle, bundle.exports);
const { SettingsScope, DEFAULT_SETTINGS_SCOPE, transport } = bundle.exports;

function render(scope = DEFAULT_SETTINGS_SCOPE, options = {}) {
  return renderToStaticMarkup(React.createElement(SettingsScope, {
    scope,
    globalFile: '/global/models',
    projectFile: '/project/models',
    overridden: scope === 'project',
    onChange: () => {},
    ...options,
  }));
}

test('settings default to global and disclose only the selected write target', () => {
  const global = render();
  assert.match(global, /保存位置/);
  assert.match(global, /aria-pressed="true"[^>]*>全局默认<\/button>/);
  assert.match(global, /aria-pressed="false"[^>]*>当前项目<\/button>/);
  assert.match(global, /\/global\/models/);
  assert.doesNotMatch(global, /\/project\/models/);

  const project = render('project');
  assert.match(project, /aria-pressed="true"[^>]*>当前项目<\/button>/);
  assert.match(project, /aria-pressed="false"[^>]*>全局默认<\/button>/);
  assert.match(project, /\/project\/models/);
  assert.doesNotMatch(project, /\/global\/models/);
});

test('project choice needs a distinct project path', () => {
  assert.doesNotMatch(render(), /disabled=""[^>]*>当前项目<\/button>/);
  for (const projectFile of [undefined, '/global/models']) {
    const html = render('global', { projectFile });
    assert.match(html, /disabled=""[^>]*>当前项目<\/button>/);
    assert.doesNotMatch(html, /disabled=""[^>]*>全局默认<\/button>/);
  }
});

test('settings transport distinguishes clearing overrides, resetting a layer and inheriting model selection', async t => {
  const calls = [];
  t.mock.method(transport, 'rpc', async (method, params) => {
    calls.push({ method, params: JSON.parse(JSON.stringify(params)) });
  });
  const workspaceKey = 'workspace-a';
  const project = { workspaceKey, scope: 'project' };
  const unset = ['maxRetries', 'limits.maxTokens'];
  await transport.updateLimitsConfig({}, true, { ...project, unset });
  await transport.updateLimitsConfig({}, true, { ...project, reset: true });
  await transport.switchModelProfile('previous', { workspaceKey, scope: 'inherit' });
  assert.deepEqual(calls, [
    { method: 'updateLimitsConfig', params: { ...project, patch: {}, persist: true, unset } },
    { method: 'updateLimitsConfig', params: { ...project, patch: {}, persist: true, reset: true } },
    { method: 'switchModelProfile', params: { workspaceKey, scope: 'inherit' } },
  ]);
});
