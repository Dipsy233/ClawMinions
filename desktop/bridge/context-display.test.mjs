import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../tests/helpers/bundle.mjs';
import { createRequire } from 'node:module';

// Bundle the real rail with the same view alias and JSX runtime as Vite.
const compiled = await build({
  stdin: {
    contents: `import React from 'react';
      import { renderToStaticMarkup } from 'react-dom/server';
      import { LeftRail } from './src/components/LeftRail';
      export { initialView, reduce } from '@claw-view';
      export function render(view, profiles) {
        return renderToStaticMarkup(React.createElement(LeftRail, {
          mode: 'live', view, profiles, touchedFiles: [], room: 'root', unreadByRoom: {},
          panelOpen: false, drawerTab: 'preview', selectedFilePath: '', demoStep: 0,
          demoAnswerText: '', demoOpted: 0, demoFollowUps: [], demoFileIdx: 0, frame: 0,
          nowMs: 1000, onSelectRoom() {}, onSelectLiveFile() {}, onSelectDemoFile() {},
        }));
      }`,
    resolveDir: new URL('..', import.meta.url).pathname.replace(/^\/(\w:)/, '$1'),
    sourcefile: 'context-display-entry.ts', loader: 'ts',
  },
  alias: { '@claw-view': new URL('../../src/shared/view/index.ts', import.meta.url).pathname.replace(/^\/(\w:)/, '$1') },
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false,
});
const bundle = { exports: {} };
new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(createRequire(import.meta.url), bundle, bundle.exports);
const { initialView, reduce, render } = bundle.exports;

function measuredView(model = 'worker') {
  const view = initialView();
  reduce(view, { type: 'runtime.start', runId: 'context-test', timestamp: '2026-01-01T00:00:00Z', data: {} }, {});
  reduce(view, { type: 'minion.spawn', minionId: 'lead', model, data: { name: 'orchestrator' } }, {});
  reduce(view, { type: 'model.complete', minionId: 'lead', model,
    usage: { inputTokens: 32000, outputTokens: 10, totalTokens: 32010 }, data: {} }, {});
  assert.equal(view.members.lead.usage.lastInput, 32000);
  return view;
}
function profile(models) {
  return [{ id: 'test', active: true, defaultModel: 'default', models, aliases: Object.keys(models) }];
}

test('real rail shows measured input tokens without a configured context window', () => {
  const html = render(measuredView(), profile({ worker: {} }));
  assert.match(html, /class="ctx-ring-pct">32\.0k<\/span>/);
  assert.match(html, /当前上下文 32\.0k/);
});

test('real rail shows percent using the member model window', () => {
  const html = render(measuredView(), profile({ worker: { contextWindowTokens: 128000 } }));
  assert.match(html, /class="ctx-ring-pct">25%<\/span>/);
  assert.match(html, /上下文占用 25%（32\.0k \/ 128\.0k）/);
});

test('a member without window metadata does not borrow another alias window', () => {
  const html = render(measuredView(), profile({ default: { contextWindowTokens: 128000 }, worker: {} }));
  assert.match(html, /class="ctx-ring-pct">32\.0k<\/span>/);
  assert.doesNotMatch(html, /class="ctx-ring-pct">25%<\/span>/);
});
