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
      import { createDraftSessions } from './src/components/chat/roomDrafts';
      export { createDraftSessions };
      export function render(view, profiles, roomDrafts = createDraftSessions()('live', 'workspace', view.runId)) {
        return renderToStaticMarkup(React.createElement(LeftRail, {
          mode: 'live', view, profiles, roomDrafts, touchedFiles: [], room: 'root', unreadByRoom: {},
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
const { initialView, reduce, render, createDraftSessions } = bundle.exports;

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

test('drafts and rail previews stay in the same workspace/run, even during reconnect', () => {
  const view = measuredView();
  const select = createDraftSessions();
  const first = select('live', '/one', view.runId);
  first.save('dm', { text: 'private\n  draft' });
  first.save('root', { text: 'active draft' });
  const rail = drafts => render(view, [], drafts);
  assert.match(rail(first), /private draft/);
  assert.doesNotMatch(rail(first), /active draft/);
  assert.equal(select('live', '/one', undefined, true), first);
  assert.doesNotMatch(rail(select('live', '/two', view.runId)), /private draft/);
  assert.doesNotMatch(rail(select('live', '/one', 'another')), /private draft/);
  assert.equal(select('demo', '/one', view.runId).get('dm'), undefined);
  assert.equal(select('live', '/one', view.runId).get('dm').text, 'private\n  draft');
  assert.equal(select('live', '/two', undefined, true), select('live', '/two'));
});

test('room draft subscriptions are local; previews preserve images, truncate only display and clear', () => {
  const view = measuredView();
  const select = createDraftSessions();
  const drafts = select('live', '/one', view.runId);
  let changes = 0;
  const unsubscribe = drafts.subscribe('dm', () => changes++);
  drafts.save('root', { text: 'root' });
  select('live', '/two', view.runId).save('dm', { text: 'other' });
  assert.equal(changes, 0);
  drafts.save('dm', { text: '', attachments: [{ uri: 'pic.png' }] });
  assert.match(render(view, [], drafts), /\[图片\]/);
  const text = 'x'.repeat(141);
  drafts.save('dm', { text });
  assert.equal(drafts.get('dm').text, text);
  assert.match(render(view, [], drafts), />x{140}</);
  drafts.save('dm', { text: '' });
  assert.equal(drafts.get('dm'), undefined);
  assert.doesNotMatch(render(view, [], drafts), /draft-tag/);
  assert.equal(changes, 3);
  unsubscribe();
  drafts.save('dm', { text: 'later' });
  assert.equal(changes, 3);
});
