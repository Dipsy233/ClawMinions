import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('WorkDrawer invalidates mutable-view projections on each event revision', async () => {
  const app = await readFile(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  const drawer = await readFile(new URL('../../src/features/artifacts/WorkDrawer.tsx', import.meta.url), 'utf8');
  assert.match(app, /view=\{view\}\s+revision=\{viewTick\}/);
  assert.match(drawer, /\}, \[view, revision\]\)/);
  assert.match(drawer, /\}, \[view, revision, collapsedNodes\]\)/);
});

test('elapsed-time clock ticks while visible independent of reduced-motion preference', async () => {
  const clock = await readFile(new URL('../../src/ui/useClock.ts', import.meta.url), 'utf8');
  assert.match(clock, /if \(!document\.hidden\)\s*\{[\s\S]*?timer = window\.setInterval\(tick, 1000\)/);
  assert.doesNotMatch(clock, /if \(!reducedMotion\.matches\)/);
});
