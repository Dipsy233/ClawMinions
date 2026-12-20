import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../tests/helpers/bundle.mjs';
const bundle = await build({ stdin: { contents: `export { DeliveryEvidence, testCommand } from './src/components/chat/DeliveryEvidence'; export { createElement } from 'react'; export { renderToStaticMarkup } from 'react-dom/server';`, resolveDir: new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), loader: 'tsx' }, bundle:true, write:false, platform:'node', format:'esm', banner:{js:`import { createRequire } from 'node:module'; const require = createRequire(${JSON.stringify(import.meta.url)});`}, logLevel:'silent' });
const { DeliveryEvidence, testCommand, createElement, renderToStaticMarkup } = await import('data:text/javascript;base64,'+Buffer.from(bundle.outputFiles[0].text).toString('base64'));
test('delivery evidence requires actual test command exit code and preserves failure output', () => {
  const item = { seq:1, kind:'act', toolName:'workspace.shell', toolArgs:JSON.stringify({command:'npm run check'}), toolResult:'2 failed', exitCode:1 };
  assert.equal(testCommand(item), 'npm run check');
  assert.equal(testCommand({...item, exitCode:undefined}), undefined);
  assert.equal(testCommand({...item, toolArgs:JSON.stringify({command:'git status'})}), undefined);
  const html = renderToStaticMarkup(createElement(DeliveryEvidence, { files:['src/a.ts'], checks:[item], onOpenFile(){} }));
  assert.match(html, /src\/a.ts/); assert.match(html, /退出 .*1/); assert.match(html, /2 failed/);
});
