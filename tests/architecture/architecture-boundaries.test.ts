import test from 'node:test';
import assert from 'node:assert/strict';
import { access, readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { posix as path } from 'node:path';
import ts from 'typescript';

const repo = new URL('../../', import.meta.url);
const roots = ['src', 'desktop/src', 'desktop/bridge', 'mobile/src'];
type Dependency = { specifier: string; line: number; typeOnly: boolean };
type ModuleEdge = { from: string; to: string };

const isTestFile = (file: string) => /\.(?:test|spec)\./.test(file);

async function collectSources(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(new URL(dir, repo), { withFileTypes: true });
  for (const entry of entries) {
    const file = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await collectSources(file));
    else if (entry.isFile() && /\.(?:tsx?|mjs)$/.test(file)) {
      // Client tsconfigs include colocated tests, so their imports also affect frontend builds.
      if (!isTestFile(file) || /^(desktop|mobile)\/src\//.test(file)) out.push(file);
    }
  }
  return out;
}

/** Parse real dependencies, including TSX and lazy imports, without matching comments or UI text. */
function imports(file: string, text: string): Dependency[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const result: Dependency[] = [];
  function visit(node: ts.Node): void {
    let literal: ts.Node | undefined;
    let typeOnly = false;
    if (ts.isImportDeclaration(node)) {
      literal = node.moduleSpecifier;
      const clause = node.importClause;
      typeOnly = clause?.isTypeOnly === true || !!(clause && !clause.name && clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every(element => element.isTypeOnly));
    }
    if (ts.isExportDeclaration(node)) {
      literal = node.moduleSpecifier;
      typeOnly = node.isTypeOnly || !!(node.exportClause && ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 && node.exportClause.elements.every(element => element.isTypeOnly));
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      literal = node.argument.literal;
      typeOnly = true;
    }
    if (ts.isExternalModuleReference(node)) {
      literal = node.expression;
      typeOnly = ts.isImportEqualsDeclaration(node.parent) && node.parent.isTypeOnly;
    }
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) literal = node.arguments[0];
    if (literal && ts.isStringLiteralLike(literal)) {
      const { line } = source.getLineAndCharacterOfPosition(literal.getStart(source));
      result.push({ specifier: literal.text, line: line + 1, typeOnly });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return result;
}

function localTarget(file: string, specifier: string): string | undefined {
  if (specifier === '@claw-view') return 'src/presentation/view/index.ts';
  if (specifier.startsWith('@claw-view/')) return path.join('src/presentation/view', specifier.slice('@claw-view/'.length));
  if (specifier.startsWith('@claw-web/')) return path.join('src/presentation/web', specifier.slice('@claw-web/'.length));
  if (specifier.startsWith('.')) return path.join(path.dirname(file), specifier);
  return undefined;
}

/** Manifest and backend contracts are public leaf modules, not aggregate dependency backdoors. */
function moduleUnit(file: string): string {
  const [root, top = '', sub] = file.split('/');
  if (root !== 'src') return `${root}/${top}`;
  if (!sub) return 'root';
  if (/^(core|runners|adapters|capabilities|presentation)$/.test(top)) return `${top}/${sub}`;
  if (top === 'plugins' && /^manifest\.[jt]s$/.test(sub)) return 'plugins/manifest';
  if (top === 'backend' && /^contracts\.[jt]s$/.test(sub)) return 'backend/contracts';
  return top;
}

function violation(file: string, specifier: string, typeOnly = false): string | undefined {
  if (file === 'src/shared/model-protocol.ts') return 'Shared protocol definitions must be dependency-free';
  const from = moduleUnit(file);
  const target = localTarget(file, specifier);
  const to = target && moduleUnit(target);
  if (from.startsWith('core/') && !to?.startsWith('core/')) return 'core may depend only on core';
  if (from === 'shared' && to !== 'shared' && to !== 'core/types') return 'shared must contain only pure foundations';
  if (from === 'platform' && target && to !== 'platform' && to !== 'shared') return 'platform must not depend on business modules';
  if (from === 'workspace' && target && to !== 'workspace' && to !== 'platform' && to !== 'shared') {
    return 'workspace policy and layout must not depend on their consumers';
  }
  if (from === 'config' && to && /^(backend|plugins|runs)(\/|$)/.test(to)) return 'config must not depend on application aggregation';
  if (from === 'plugins/manifest' && target && to !== from && to !== 'platform' && to !== 'shared') {
    return 'plugin manifest must remain a leaf dependency';
  }
  if (from === 'backend/contracts' && !typeOnly) return 'backend contracts must use type-only dependencies';
  if (from === 'backend/contracts' && to === 'backend') return 'backend contracts must not depend on their implementation';
  if (from === 'presentation/view' && to !== from) return 'presentation/view must be self-contained';
  if (from === 'presentation/copy' && to !== from && to !== 'presentation/view') return 'presentation/copy may depend only on view';
  if ((from === 'backend' || from === 'backend/contracts' || from === 'debug') &&
    (to === 'cli' || to === 'tui' || to === 'root' || to?.startsWith('presentation/') || to?.startsWith('desktop/'))) {
    return 'Backend and debug must not depend on presentation clients or the aggregate SDK';
  }
  if (from === 'backend' && to === 'debug') return 'Debug is a client of the backend';
  if (from === 'debug' && /^(node:)?child_process$/.test(specifier)) return 'Debug must run in process';
  const webClient = from === 'desktop/src' || from === 'mobile/src';
  const browser = webClient || from.startsWith('presentation/');
  if (browser && isBuiltin(specifier) && !isTestFile(file)) return 'Presentation code cannot depend on Node builtins';
  if (from === 'presentation/web' && /^@(?:tauri-apps|capacitor)\//.test(specifier)) {
    return 'Shared web primitives must not depend on client platform APIs';
  }
  if (!target || !to || from === to) return;

  if (webClient && to === 'presentation/web' &&
    /^@claw-web\/(?:components\/[^/]+|lib\/[^/]+|[^/]+\.css)$/.test(specifier)) return;
  if (browser && target === 'src/shared/model-protocol.js') return;
  if (browser && to !== 'presentation/view' && to !== 'presentation/copy') {
    return 'Web code must not depend on another client or the host';
  }
  if (target === 'dist/index.js' && from === 'desktop/bridge') return;
  if (/^src\/(?:plugins\/manifest|backend\/contracts)\.[jt]s$/.test(target)) return; // Public leaf entry points.
  if (to === 'shared' && /^src\/shared\/[^/]+\.[jt]s$/.test(target)) return;
  if (target.startsWith('src/') && /^index(?:\.[jt]s)?$/.test(path.basename(target)) &&
    path.dirname(target) === `src/${to}` && to !== 'presentation/web') return;
  return `private cross-module import (${target}); use the public barrel`;
}

/** Strongly connected module groups; type-only edges are excluded by the caller. */
function moduleCycles(edges: ModuleEdge[]): string[][] {
  const graph = new Map<string, Set<string>>();
  for (const { from, to } of edges) {
    if (!graph.has(from)) graph.set(from, new Set());
    if (!graph.has(to)) graph.set(to, new Set());
    if (from !== to) graph.get(from)!.add(to);
  }
  const indices = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const active = new Set<string>();
  const cycles: string[][] = [];
  let nextIndex = 0;
  function visit(unit: string): void {
    indices.set(unit, nextIndex);
    low.set(unit, nextIndex++);
    stack.push(unit);
    active.add(unit);
    for (const target of graph.get(unit)!) {
      if (!indices.has(target)) {
        visit(target);
        low.set(unit, Math.min(low.get(unit)!, low.get(target)!));
      } else if (active.has(target)) {
        low.set(unit, Math.min(low.get(unit)!, indices.get(target)!));
      }
    }
    if (low.get(unit) !== indices.get(unit)) return;
    const group: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      active.delete(member);
      group.push(member);
    } while (member !== unit);
    if (group.length > 1) cycles.push(group.sort());
  }
  for (const unit of graph.keys()) if (!indices.has(unit)) visit(unit);
  return cycles.sort((left, right) => left.join('/').localeCompare(right.join('/')));
}

test('architecture guardrails: dependency direction, public entries and no runtime module cycles', async () => {
  const violations: string[] = [];
  const runtimeEdges: ModuleEdge[] = [];
  for (const root of roots) {
    const files = await collectSources(root);
    assert.ok(files.length > 0, `must scan ${root}`);
    for (const file of files) {
      const source = await readFile(new URL(file, repo), 'utf8');
      for (const { specifier, line, typeOnly } of imports(file, source)) {
        const error = violation(file, specifier, typeOnly);
        if (error) violations.push(`${file}:${line} ${specifier}: ${error}`);
        const target = localTarget(file, specifier);
        if (target && !typeOnly && !isTestFile(file)) runtimeEdges.push({ from: moduleUnit(file), to: moduleUnit(target) });
      }
    }
  }
  assert.deepEqual(violations, []);
  assert.deepEqual(moduleCycles(runtimeEdges), [], 'runtime module dependencies must remain acyclic');
});

test('boundary checks distinguish dependencies from quoted imports and reject SDK, alias and UI backdoors', () => {
  const file = 'src/presentation/web/components/Card.tsx';
  const source = [
    `// import 'node:fs'`,
    `const card = <span>{"import('example')"}</span>;`,
    `import type { Phrase } from '@claw-view';`,
    `export { title } from '../../../tui/index.js';`,
    `type Word = import('../../copy/words.js').WordKey;`,
    `const load = () => import(\`@claw-web/../view/reduce\`);`,
  ].join('\n');
  const edges = imports(file, source);
  assert.deepEqual(edges.map(edge => edge.line), [3, 4, 5, 6]);
  assert.deepEqual(edges.filter(edge => violation(file, edge.specifier, edge.typeOnly)).map(edge => edge.line), [4, 5, 6]);
  assert.ok(violation('src/index.ts', './backend/sessions/factory.js'));
  assert.ok(violation('src/backend/index.ts', '../tui/index.js'));
  assert.ok(violation('src/backend/index.ts', '../debug/index.js'));
  assert.ok(violation('src/backend/index.ts', '../presentation/view/index.js'));
  assert.ok(violation('src/debug/index.ts', '../cli/index.js'));
  assert.ok(violation('src/debug/index.ts', 'node:child_process'));
  assert.equal(violation('src/debug/index.ts', '../backend/index.js'), undefined);
  assert.ok(violation('src/core/runtime/index.ts', 'node:fs'));
  assert.ok(violation('src/shared/guards.ts', 'node:fs'));
  assert.ok(violation('src/shared/guards.ts', '../platform/index.js'));
  assert.ok(violation('src/platform/json-files.ts', '../config/index.js'));
  assert.ok(violation('src/workspace/index.ts', '../runs/index.js'));
  assert.ok(violation('src/config/index.ts', '../plugins/manifest.js'));
  assert.ok(violation('src/config/index.ts', '../backend/index.js', true));
  assert.ok(violation('src/config/index.ts', '../runs/index.js'));
  assert.ok(violation('src/plugins/manifest.ts', '../config/index.js'));
  assert.equal(violation('src/plugins/index.ts', './manifest.js'), undefined);
  assert.equal(violation('src/plugins/index.ts', '../backend/contracts.js', true), undefined);
  assert.ok(violation('src/backend/contracts.ts', '../plugins/index.js'));
  assert.ok(violation('src/backend/contracts.ts', './index.js', true));
  assert.ok(violation('src/presentation/view/index.ts', '@claw-web/lib/format'));
  assert.ok(violation('src/presentation/copy/index.ts', 'node:os'));
  assert.ok(violation(file, 'node:path'));
  assert.ok(violation(file, '@tauri-apps/api/core'));
  assert.ok(violation(file, '@capacitor/core'));
  assert.equal(violation(file, '../../../shared/model-protocol.js'), undefined);
  assert.ok(violation(file, '../../../platform/index.js'));
  assert.ok(violation('src/shared/model-protocol.ts', 'node:fs'));
  assert.ok(violation('src/shared/model-protocol.ts', './guards.js'));
  assert.ok(violation(file, '@claw-view/reduce'));
  assert.ok(violation('mobile/src/app.tsx', '../../desktop/src/lib/format'));
  const clientTest = 'mobile/src/integration/feature.test.ts';
  assert.equal(violation(clientTest, 'node:test'), undefined);
  assert.equal(violation(clientTest, '@claw-view'), undefined);
  assert.ok(violation(clientTest, '../../../src/tui/index'));
  assert.ok(violation(clientTest, '../../../src/backend/contracts.js', true));
  assert.ok(violation('desktop/src/app.tsx', '../../src/presentation/view/reduce'));
  assert.ok(violation('desktop/src/app.tsx', '../../src/presentation/web/lib/format'));
  assert.equal(violation('desktop/src/app.tsx', '../../src/shared/model-protocol.js'), undefined);
  assert.ok(violation('desktop/src/app.tsx', '../../src/shared/guards.js'));
  assert.ok(violation('desktop/src/app.tsx', '@claw-web/lib/../private'));
  assert.equal(violation('desktop/src/app.tsx', '@claw-web/lib/format'), undefined);
  assert.equal(violation('desktop/bridge/workspaces/workspace-worker.mjs', '../../../dist/index.js'), undefined);
  assert.ok(violation('desktop/bridge/workspaces/workspace-worker.mjs', '../../../dist/cli/index.js'));
});

test('runtime cycle checks retain value dependencies but ignore type-only contracts', () => {
  const edges = imports('src/example.ts', [
    `import type { A } from './a/index.js';`,
    `import { type B } from './b/index.js';`,
    `export type { C } from './c/index.js';`,
    `export { type D } from './d/index.js';`,
    `type E = import('./e/index.js').E;`,
    `import { type F, value } from './f/index.js';`,
    `export { value } from './g/index.js';`,
    `const load = () => import('./h/index.js');`,
    `import type I = require('./i/index.js');`,
    `import J = require('./j/index.js');`,
    `export type * from './k/index.js';`,
    `const dependency = require('./l/index.js');`,
  ].join('\n'));
  assert.deepEqual(edges.filter(edge => !edge.typeOnly).map(edge => edge.line), [6, 7, 8, 10, 12]);
  assert.deepEqual(moduleCycles([{ from: 'plugins', to: 'config' }, { from: 'plugins', to: 'plugins/manifest' }]), []);
  assert.deepEqual(moduleCycles([
    { from: 'plugins', to: 'config' }, { from: 'config', to: 'plugins' },
    { from: 'backend', to: 'plugins' }, { from: 'plugins', to: 'plugins' },
  ]), [['config', 'plugins']]);
});

test('backend contracts erase to an empty JavaScript module', async () => {
  const source = await readFile(new URL('src/backend/contracts.ts', repo), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true, removeComments: true },
  });
  assert.match(outputText, /^\s*(?:export\s*\{\s*\};?)?\s*$/);
});

test('published package entry points resolve to public source entries with matching declarations', async () => {
  const pkg = JSON.parse(await readFile(new URL('package.json', repo), 'utf8')) as {
    main: string;
    types: string;
    exports: Record<string, { default: string; types: string }>;
  };
  assert.equal(pkg.main, pkg.exports['.']?.default);
  assert.equal(pkg.types, pkg.exports['.']?.types);
  for (const [name, entry] of Object.entries(pkg.exports)) {
    assert.match(entry.default, /^\.\/dist\/.+\.js$/, `${name} must expose a compiled source entry`);
    assert.equal(entry.types, entry.default.replace(/\.js$/, '.d.ts'), `${name} declarations must match the entry point`);
    const source = entry.default.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts');
    const publicEntry = source === 'src/index.ts' || source === `src/${moduleUnit(source)}/index.ts` ||
      /^src\/(?:plugins\/manifest|backend\/contracts)\.ts$/.test(source) || /^src\/shared\/[^/]+\.ts$/.test(source);
    assert.ok(publicEntry, `${name} must expose a public source entry, not an internal file`);
    await access(new URL(source, repo));
  }
});
