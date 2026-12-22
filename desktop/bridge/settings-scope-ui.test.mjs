import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../tests/helpers/bundle.mjs';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const compiled = await build({
  entryPoints: ['desktop/src/components/SettingsScope.tsx'],
  bundle: true,
  write: false,
  format: 'cjs',
  jsx: 'automatic',
  platform: 'node',
  external: ['react', 'react-dom', 'react-dom/server'],
});
const bundle = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), bundle, bundle.exports);
const { SettingsScope, DEFAULT_SETTINGS_SCOPE } = bundle.exports;

function render(scope) {
  return renderToStaticMarkup(React.createElement(SettingsScope, {
    scope,
    globalFile: '/global/models',
    projectFile: '/project/models',
    overridden: scope === 'project',
    onChange: () => {},
  }));
}

test('settings scope labels and selected state preserve project/global semantics', () => {
  const project = render('project');
  assert.match(project, /保存位置/);
  assert.match(project, /当前项目/);
  assert.match(project, /全局默认/);
  assert.match(project, /aria-pressed="true"[^]*>当前项目<\/button>/);
  assert.match(project, /当前项目[^]*<\/button>/);
  assert.match(project, /\/project\/models/);

  const global = render('global');
  assert.match(global, /当前项目/);
  assert.match(global, /aria-pressed="true"[^]*>全局默认<\/button>/);
  assert.match(global, /\/global\/models/);
});

test('global is fallback and project overrides are auto-selected on first load only', async () => {
  assert.equal(DEFAULT_SETTINGS_SCOPE, 'global');
  for (const path of [
    'desktop/src/components/CompactModal.tsx',
    'desktop/src/components/PreferencesModal.tsx',
    'desktop/src/components/ModelConfigModal.tsx',
    'desktop/src/components/modals/BudgetModalBody.tsx',
    'desktop/src/components/extensions/ResourceScopeDialog.tsx',
    'desktop/src/components/extensions/PluginConfigForm.tsx',
    'desktop/src/components/extensions/PluginScaffoldDialog.tsx',
  ]) {
    const source = await readFile(new URL(`../${path.slice('desktop/'.length)}`, import.meta.url), 'utf8');
    assert.match(source, /useState[^;]*DEFAULT_SETTINGS_SCOPE/, `${path} should initialize from the shared default`);
  }
  const compact = await readFile(new URL('../src/components/CompactModal.tsx', import.meta.url), 'utf8');
  assert.match(compact, /Object\.keys\(data\.project\)\.length > 0/);
  assert.match(compact, /autoScopeWorkspace\.current !== activeWorkspaceKey/);
  const budget = await readFile(new URL('../src/components/modals/BudgetModalBody.tsx', import.meta.url), 'utf8');
  assert.match(budget, /Object\.keys\(data\.project\)\.length > 0/);
  assert.match(budget, /placeholder=\{scope === 'project'/);
  assert.match(budget, /if \(value\.trim\(\) === ''\) return scope === 'project' && project\[f\.key\] !== undefined/);
  assert.match(budget, /unset\.push\(\['maxTokens', 'maxConcurrent', 'maxMinions', 'maxTurns'\]\.includes\(key\) \? `limits\.\$\{key\}` : key\)/);
  assert.match(budget, /placeholder=\{scope === 'project' && \(project\[key\] === undefined \|\| draft\[key\]\?\.trim\(\) === ''\) \? inheritedInitial\(field\) : undefined\}/);
  assert.match(budget, /onUpdateLimits\(patch, persist, scope, reset, unset\.length \? unset : undefined\)/);
  const transport = await readFile(new URL('../src/lib/transport.ts', import.meta.url), 'utf8');
  assert.match(transport, /unset\?: string\[\]/);
  assert.match(transport, /unset: options\?\.unset/);
  const actions = await readFile(new URL('../src/hooks/useChatActions.ts', import.meta.url), 'utf8');
  assert.match(actions, /reset\?: boolean, unset\?: string\[\]/);
  assert.match(actions, /scope, reset, unset \}\)/);
  const model = await readFile(new URL('../src/components/ModelConfigModal.tsx', import.meta.url), 'utf8');
  assert.match(model, /autoScopeWorkspace\.current !== activeWorkspaceKey/);
  assert.match(model, /typeof next\.project === 'string' && next\.project\.trim\(\) !== ''/);
  const preferences = await readFile(new URL('../src/components/PreferencesModal.tsx', import.meta.url), 'utf8');
  assert.match(preferences, /Object\.keys\(projectPreferences\)\.length \? 'project' : DEFAULT_SETTINGS_SCOPE/);
  assert.match(preferences, /scopeTouched\.current = true/);
  const resource = await readFile(new URL('../src/components/extensions/ResourceScopeDialog.tsx', import.meta.url), 'utf8');
  assert.match(resource, /data\.project\[key\] !== undefined/);
  assert.match(resource, /autoScopeContext\.current !== context/);
  assert.match(resource, /: DEFAULT_SETTINGS_SCOPE/);
  const plugin = await readFile(new URL('../src/components/extensions/PluginConfigForm.tsx', import.meta.url), 'utf8');
  assert.match(plugin, /Object\.keys\(config\.project\)\.length === 0 \? DEFAULT_SETTINGS_SCOPE : 'project'/);
  assert.match(plugin, /if \(isNewContext\)/);
});

test('project choice is unavailable only when project and global paths are the same', () => {
  const html = renderToStaticMarkup(React.createElement(SettingsScope, {
    scope: 'global',
    globalFile: '/same/settings.json',
    projectFile: '/same/settings.json',
    overridden: false,
    onChange: () => {},
  }));
  assert.match(html, /disabled=""[^]*>当前项目<\/button>/);
  assert.doesNotMatch(html, /全局默认[^]*disabled/);
});
