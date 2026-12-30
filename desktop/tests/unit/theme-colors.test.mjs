import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = relative => readFileSync(path.join(root, relative), 'utf8');
const normalize = value => value.replace(/\s+/g, ' ').trim();
const deepToken = /var\(--(?:g|r|o|b2|p|c|y|accent)\)/;
const paintNames = new Set(['background', 'backgroundColor', 'fill', 'stroke', 'accentColor']);
function files(directory) {
  return readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = `${directory}/${entry.name}`;
    return entry.isDirectory() ? files(relative) : /\.(?:css|tsx)$/.test(entry.name) ? [relative] : [];
  });
}
function cssRules(source) {
  return [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(([, selector, body]) => ({ selector: normalize(selector), body }));
}

// A closed inventory for this specific deep-text-token / graphic-paint regression,
// not a general color linter or cross-file value resolver. Border/outline, ordinary
// text and currentColor are intentionally outside it. Dynamic chains run in E2E.
test('all direct/mixed deep semantic paint consumers are explicit retained exceptions', () => {
  const found = [];
  for (const relative of [...files('desktop/src'), ...files('src/presentation/web')]) {
    const source = read(relative);
    if (relative.endsWith('.css')) {
      for (const { selector, body } of cssRules(source)) {
        for (const [, property, value] of body.matchAll(/(?:^|;)\s*(background(?:-color)?|fill|stroke|accent-color)\s*:\s*([^;]+)/g)) {
          if (deepToken.test(value)) found.push(`${relative} | ${selector} | ${property}: ${normalize(value)}`);
        }
      }
    } else {
      const ast = ts.createSourceFile(relative, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const visit = node => {
        if (ts.isPropertyAssignment(node) && paintNames.has(node.name.getText(ast))) {
          const value = normalize(node.initializer.getText(ast));
          if (deepToken.test(value)) found.push(`${relative} | TSX | ${node.name.getText(ast)}: ${value}`);
        }
        if (ts.isJsxAttribute(node) && paintNames.has(node.name.getText(ast)) && node.initializer) {
          const value = normalize(node.initializer.getText(ast));
          if (deepToken.test(value)) found.push(`${relative} | JSX | ${node.name.getText(ast)}=${value}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  }
  const expected = [
    // Existing selected/hover/focus affordances, not identity or status paint.
    'desktop/src/features/chat/conversation.css | .turn-nav-dot:hover, .turn-nav-dot:focus-visible | background: var(--accent)',
    'desktop/src/features/chat/conversation.css | .turn-nav-dot.is-active | background: var(--accent)',
    'desktop/src/features/chat/conversation.css | .inbar.is-dragover | background: color-mix(in srgb, var(--accent) 8%, var(--bar))',
    'desktop/src/features/chat/team-sidebar.css | .org-canvas:not(.is-panning) .org-card:hover, .org-card:focus-visible | background: color-mix(in srgb, var(--accent) 8%, var(--paper))',
    'desktop/src/features/sessions/navigation.css | .ws-run-row.is-pinned:not(.on) | background: color-mix(in srgb, var(--accent) 4.5%, transparent)',
    'desktop/src/features/settings/settings-scope.css | .pref-pages button[aria-pressed=true]::after | background: var(--accent)',
    'desktop/src/styles/app.css | ::selection | background: color-mix(in srgb, var(--accent) 34%, transparent)',
    'desktop/src/styles/app.css | .tab.on:after | background: var(--accent)',
    'desktop/src/styles/app.css | #divider:hover:before, body.resizing #divider:before | background: var(--accent)',
    'desktop/src/styles/dock.css | .dock-btn::before | background: var(--accent)',
    'desktop/src/styles/messages.css | button.chat-reply-quote:hover, .chat-reply-quote.is-clickable:hover | background: color-mix(in srgb, var(--accent) 14%, var(--bg))',
    'desktop/src/styles/workbench.css | .command-palette [aria-selected="true"]::before | background: var(--accent)',
    'desktop/src/styles/workbench.css | #rail-divider:hover::after, #rail-divider:focus-visible::after | background: var(--accent)',
    // Gradient is clipped to short thought-kind TEXT, not a graphic fill.
    'desktop/src/styles/motion.css | .trace-card.is-think.is-running .trace-kind | background: linear-gradient( 105deg, var(--accent) 15%, color-mix(in srgb, #ffffff 78%, var(--accent)) 48%, var(--accent) 82% )',
    // Existing graph-only local aliases are checked below; runtime resolves 7 identities.
    "desktop/src/features/artifacts/LedgerView.tsx | TSX | background: seg.failed ? 'var(--r)' : seg.kind === 'tool' ? 'var(--b2)' : vis.color",
    // Shared renderer is not changed; desktop's actual readonly checkbox override is below.
    "src/presentation/web/components/MarkdownText.tsx | TSX | accentColor: 'var(--accent)'",
  ];
  assert.deepEqual(found.sort(), expected.sort());
});

test('dynamic graph aliases remain on the existing text-free leaves', () => {
  for (const [relative, selector, tokens] of [
    ['desktop/src/styles/app.css', '.lane-abs-seg', ['y', 'p', 'b2', 'g', 'o', 'c', 'r']],
    ['desktop/src/features/chat/crew.css', '.member-dot', ['g', 'r', 'p', 'o', 'b2']],
  ]) {
    const rule = cssRules(read(relative)).find(rule => rule.selector === selector);
    assert.ok(rule, selector);
    for (const token of tokens) assert.match(rule.body, new RegExp(`--${token}:\\s*var\\(--${token}-fill\\)`), `${selector} ${token}`);
  }
  const ledger = read('desktop/src/features/artifacts/LedgerView.tsx');
  assert.match(ledger, /className=\{`lane-abs-seg is-\$\{seg\.kind\}`\}/);
  for (const relative of ['desktop/src/features/chat/LeftRail.tsx', 'desktop/src/features/chat/TeamSidebar.tsx', 'desktop/src/features/sessions/SessionRail.tsx']) {
    assert.match(read(relative), /<span\s+className=\{`member-dot[^`]+`\}[^>]*\/>/, relative);
  }
});

test('desktop readonly markdown checkbox overrides the shared inline deep accent locally', () => {
  const rules = cssRules(read('desktop/src/styles/app.css'));
  assert.ok(rules.some(rule => rule.selector === '.md .md-task-checkbox' && /accent-color:\s*var\(--accent-fill\)\s*!important/.test(rule.body)));
});
