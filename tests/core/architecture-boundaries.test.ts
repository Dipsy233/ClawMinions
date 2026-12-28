import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { posix as path } from 'node:path';
import ts from 'typescript';

const repo = new URL('../../', import.meta.url);
const roots = ['src', 'desktop/src', 'desktop/bridge', 'mobile/src'];

async function collectSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(new URL(dir, repo), { withFileTypes: true });
  for (const entry of entries) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await collectSources(file));
    else if (entry.isFile() && /\.(?:tsx?|mjs)$/.test(file) && !/\.(?:test|spec)\./.test(file)) out.push(file);
  }
  return out;
}

/** Parse literal dependencies, including TSX, type imports and lazy imports, without matching comments or UI text. */
function imports(file: string, text: string): { specifier: string; line: number }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const result: { specifier: string; line: number }[] = [];
  function visit(node: ts.Node): void {
    let literal: ts.Node | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) literal = node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) literal = node.argument.literal;
    if (ts.isExternalModuleReference(node)) literal = node.expression;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) literal = node.arguments[0];
    if (literal && ts.isStringLiteralLike(literal)) {
      const { line } = source.getLineAndCharacterOfPosition(literal.getStart(source));
      result.push({ specifier: literal.text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

function localTarget(file: string, specifier: string): string | undefined {
  if (specifier === '@claw-view') return 'src/shared/view/index.ts';
  if (specifier.startsWith('@claw-view/')) return path.join('src/shared/view', specifier.slice('@claw-view/'.length));
  if (specifier.startsWith('@claw-web/')) return path.join('src/shared/web', specifier.slice('@claw-web/'.length));
  if (specifier.startsWith('.')) return path.join(path.dirname(file), specifier);
  return undefined;
}

/** Top-level shared utilities are public files; view, ui-copy, and Web are separate layers. */
function moduleUnit(file: string): string {
  const [root, top = '', sub, leaf] = file.split('/');
  if (root !== 'src') return `${root}/${top}`;
  if (!sub) return 'root';
  if (/^(core|runners|adapters|capabilities)$/.test(top) || (top === 'shared' && leaf)) return `${top}/${sub}`;
  return top;
}

function violation(file: string, specifier: string): string | undefined {
  if (file === 'src/shared/model-protocol.ts') return 'Shared protocol definitions must be dependency-free';
  const from = moduleUnit(file);
  const target = localTarget(file, specifier);
  const to = target && moduleUnit(target);
  if (from.startsWith('core/') && !to?.startsWith('core/')) return 'core may depend only on core';
  if (from === 'shared/view' && to !== from) return 'shared/view must be self-contained';
  if (from === 'shared/ui-copy' && to !== from && to !== 'shared/view') return 'ui-copy may depend only on view';
  if ((from === 'backend' || from === 'debug') && (to === 'cli' || to === 'tui' || to === 'root')) {
    return 'Backend and debug must not depend on CLI/TUI or the aggregate SDK';
  }
  if (from === 'backend' && to === 'debug') return 'Debug is a client of the backend';
  if (from === 'debug' && /^(node:)?child_process$/.test(specifier)) return 'Debug must run in process';
  const webClient = from === 'desktop/src' || from === 'mobile/src';
  const browser = webClient || from === 'shared/web';
  if (browser && isBuiltin(specifier)) return 'Web code cannot depend on Node builtins';
  if (!target || !to || from === to) return;

  if (webClient && to === 'shared/web') return; // @claw-web/* is the public component/library surface.
  if (from === 'shared/web' && target === 'src/shared/model-protocol.js') return;
  if (browser && to !== 'shared/view' && to !== 'shared/ui-copy') {
    return 'Web code must not depend on another client or the host';
  }
  if (from === 'shared' && to !== 'core/types') return 'shared utilities may depend only on core types';
  if (target === 'dist/index.js' && from === 'desktop/bridge') return;
  if (to === 'shared' && /^src\/shared\/[^/]+\.[jt]s$/.test(target)) return;
  if (target.startsWith('src/') && /^index(?:\.[jt]s)?$/.test(path.basename(target)) &&
    path.dirname(target) === `src/${to}` && to !== 'shared/web') return;
  return `private cross-module import (${target}); use the public barrel`;
}

test('architecture guardrails: core isolation, shared layer direction and cross-module barrels including SDK and clients', async () => {
  const violations: string[] = [];
  for (const root of roots) {
    const files = await collectSources(root);
    assert.ok(files.length > 0, `must scan ${root}`);
    for (const file of files) {
      const source = await readFile(new URL(file, repo), 'utf8');
      for (const { specifier, line } of imports(file, source)) {
        const error = violation(file, specifier);
        if (error) violations.push(`${file}:${line} ${specifier}: ${error}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('boundary checks distinguish actual dependencies from quoted imports and reject SDK, alias and UI backdoors', () => {
  const file = 'src/shared/web/components/Card.tsx';
  const source = [
    `// import 'node:fs'`,
    `const card = <span>{"import('example')"}</span>;`,
    `import type { Phrase } from '@claw-view';`,
    `export { title } from '../../../tui/index.js';`,
    `type Word = import('../../ui-copy/words.js').WordKey;`,
    `const load = () => import(\`@claw-web/../view/reduce\`);`,
  ].join('\n');
  const edges = imports(file, source);
  assert.deepEqual(edges.map(edge => edge.line), [3, 4, 5, 6]);
  assert.deepEqual(edges.filter(edge => violation(file, edge.specifier)).map(edge => edge.line), [4, 5, 6]);
  assert.ok(violation('src/index.ts', './backend/trace.js'));
  assert.ok(violation('src/backend/index.ts', '../tui/index.js'));
  assert.ok(violation('src/backend/index.ts', '../debug/index.js'));
  assert.ok(violation('src/debug/index.ts', '../cli/index.js'));
  assert.ok(violation('src/debug/index.ts', 'node:child_process'));
  assert.equal(violation('src/debug/index.ts', '../backend/index.js'), undefined);
  assert.ok(violation('src/core/runtime/index.ts', 'node:fs'));
  assert.ok(violation('src/shared/view/index.ts', '@claw-web/lib/format'));
  assert.ok(violation(file, 'node:path'));
  assert.equal(violation(file, '../../model-protocol.js'), undefined);
  assert.ok(violation(file, '../../fs-safe.js'));
  assert.ok(violation('src/shared/model-protocol.ts', 'node:fs'));
  assert.ok(violation('src/shared/model-protocol.ts', './fs-safe.js'));
  assert.ok(violation(file, '@claw-view/reduce'));
  assert.ok(violation('mobile/src/app.tsx', '../../desktop/src/lib/format'));
  assert.ok(violation('desktop/src/app.tsx', '../../src/shared/view/reduce'));
});
