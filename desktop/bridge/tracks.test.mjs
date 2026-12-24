import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from '../tests/helpers/bundle.mjs';

const compiled = await build({
  stdin: {
    contents: `export { initialView, reduce } from '@claw-view';
      export { liveScore, mergeClips, rulerTicks, timeScale } from './src/lib/tracks';
      export * from './src/lib/demoData';`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    sourcefile: 'tracks-entry.ts', loader: 'ts',
  },
  alias: { '@claw-view': fileURLToPath(new URL('../../src/shared/view/index.ts', import.meta.url)) },
  bundle: true, platform: 'node', format: 'esm', write: false,
});
const {
  initialView, reduce, liveScore, mergeClips, rulerTicks, timeScale,
  DEMO_ASK_AT, demoBeats, demoEnd, demoScore, getDemoPatch,
} = await import('data:text/javascript;base64,' + Buffer.from(compiled.outputFiles[0].text).toString('base64'));

const T0 = Date.parse('2026-01-01T00:00:00Z');
function recordedRun(events) {
  const view = initialView();
  for (const [seconds, event] of events) {
    reduce(view, { runId: 'tracks', timestamp: new Date(T0 + seconds * 1000).toISOString(), data: {}, ...event }, {});
  }
  return view;
}
const spawn = (minionId, name) => ({ type: 'minion.spawn', minionId, data: { name } });
const tool = (type, minionId, name, id, data = {}) => ({ type: `tool.${type}`, minionId, data: { name, toolCallId: id, ...data } });

test('a live run is laid out by member and time; messaging tools do not repeat as clips', () => {
  const view = recordedRun([
    [0, { type: 'runtime.start' }],
    [0, spawn('lead', 'orchestrator')],
    [1, spawn('nav', 'nav')],
    [2, tool('start', 'nav', 'edit', 'a', { arguments: '{"path":"src/Nav.tsx"}' })],
    [6, { ...tool('complete', 'nav', 'edit', 'a', { arguments: '{"path":"src/Nav.tsx"}', result: 'ok' }), durationMs: 4000 }],
    [7, tool('start', 'nav', 'send', 'b')],
    [8, { ...tool('complete', 'nav', 'send', 'b', { result: 'ok' }), durationMs: 1000 }],
    [9, tool('start', 'nav', 'shell', 'c', { arguments: '{"command":"npm test"}' })],
  ]);
  const score = liveScore(view, T0 + 12_000);
  assert.deepEqual(score.lanes.map((lane) => lane.id), ['lead', 'nav']);
  const [edit, running, ...rest] = score.lanes[1].clips;
  assert.deepEqual(rest, []);
  assert.deepEqual([edit.kind, edit.label, edit.file, edit.start, edit.end], ['edit', 'Nav.tsx', 'src/Nav.tsx', 2000, 6000]);
  assert.deepEqual([running.kind, running.label, running.start, running.end], ['tool', 'npm test', 9000, null]);
  assert.equal(score.end, 12_000);
});

test('long idle stretches are shortened and every position maps back to its time', () => {
  const score = {
    lanes: [{ clips: [{ start: 0, end: 10_000 }, { start: 600_000, end: 620_000 }] }],
    links: [], end: 620_000,
  };
  const scale = timeScale(score);
  assert.equal(scale.breaks.length, 1);
  assert.equal(scale.breaks[0].ms, 590_000);
  assert.ok(scale.x(620_000) <= 1);
  for (const ms of [0, 5_000, 10_000, 300_000, 600_000, 615_000]) assert.ok(Math.abs(scale.ms(scale.x(ms)) - ms) < 1, String(ms));
  const ticks = rulerTicks(scale, 0.1).map((tick) => tick.x);
  assert.ok(ticks.length > 1 && ticks.every((x, i) => !i || x - ticks[i - 1] >= 0.098));
});

test('clips too thin to tell apart are joined, but a failure always stays visible', () => {
  const clip = (id, start, end, extra = {}) => ({ id, kind: 'tool', start, end, label: id, ...extra });
  assert.equal(mergeClips([clip('a', 0, 10), clip('b', 12, 20), clip('c', 900, 1200)], 100).length, 2);
  assert.equal(mergeClips([clip('a', 0, 10), clip('b', 12, 20, { failed: true })], 100).length, 2);
});

test('both demo endings share one past, stay in order and end with different files', () => {
  const at = (clock, choice) => demoScore({ clock, choice, answer: 'x' }, clock);
  const shape = (score) => score.lanes.map((lane) => lane.clips.map(({ id, start, end }) => [id, start, end]));
  assert.deepEqual(shape(at(DEMO_ASK_AT, 0)), shape(at(DEMO_ASK_AT, 1)));
  for (const choice of [0, 1]) {
    const done = at(demoEnd(choice), choice);
    assert.equal(done.hold, undefined);
    for (const lane of done.lanes) {
      lane.clips.forEach((clip, i) => {
        assert.ok(clip.end > clip.start, clip.id);
        if (i) assert.ok(clip.start >= lane.clips[i - 1].end, `${clip.id} overlaps`);
      });
    }
    const beats = demoBeats(choice);
    assert.ok(beats.every((beat, i) => !i || beat > beats[i - 1]));
  }
  assert.ok(at(DEMO_ASK_AT, 0).hold);
  const nav = (choice) => getDemoPatch(1, { clock: demoEnd(choice), choice, answer: 'x' }).join('\n');
  assert.match(nav(0), /!compact/);
  assert.match(nav(1), /variant="row"/);
});
