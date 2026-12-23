// Run after npm run build. Optional argument: a second checkout's dist/ directory.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dist = resolve(process.argv[2] ?? 'dist');
const load = file => import(pathToFileURL(join(dist, file)).href);
const { BoundedText, createWorkspaceCapabilities, readWorkspaceSlice } = await load('capabilities/workspace/index.js');
const { analyzeRun } = await load('backend/index.js');
const workspace = await mkdtemp(join(tmpdir(), 'claw-scale-'));
const signal = new AbortController().signal;
async function measure(label, run) {
  await run();
  const samples = [];
  for (let i = 0; i < 5; i++) {
    const start = performance.now();
    await run();
    samples.push(performance.now() - start);
  }
  console.log(`${label}: ${samples.sort((a, b) => a - b)[2].toFixed(2)} ms (median of 5)`);
}
try {
  const { Runtime } = await load('core/runtime/index.js');
  const { createOrgCapabilities } = await load('capabilities/org/index.js');
  const runtime = new Runtime({ workspace, capabilities: createOrgCapabilities(), runner: { run: async () => ({}) } });
  const base = { model: 'offline', instructions: '', capabilities: [] };
  const entry = await runtime.start({ ...base, name: 'entry', capabilities: ['org.spawn_team', 'org.wait'].map(name => ({ name, delegable: false })) });
  const count = 3000;
  const [first] = await runtime.spawnTeam(entry.id, Array.from({ length: count }, (_, i) => ({
    ...base, name: `p${i}`, waitFor: i + 1 < count ? [`p${i + 1}`] : [],
  })), { linkPeers: false });
  await measure(`org.wait, ${count}-member dependency chain`, () => {
    assert.deepEqual(runtime.wait(entry.id, [first.id]).pending, [first.id]);
  });
  const line = 'row 数据 123456789\n';
  const body = line.repeat(100_000);
  await writeFile(join(workspace, 'rows.txt'), body);
  await measure('bounded output, 100k fragments', () => {
    const output = new BoundedText(16000);
    for (let i = 0; i < 100_000; i++) output.add(line);
    assert.ok(output.text().startsWith(body.slice(0, 8000)) && output.text().includes(body.slice(-8000)));
    assert.equal(output.totalChars, body.length);
  });
  await measure('readWorkspaceSlice, 100k lines', async () => {
    const slice = await readWorkspaceSlice(workspace, { path: 'rows.txt' }, { signal });
    assert.equal(slice.endLine, 100_000);
    assert.ok(slice.content.includes('100000| row 数据'));
  });
  const root = join(workspace, 'tree');
  await mkdir(root);
  await writeFile(join(root, 'index.txt'), 'needle\n');
  for (let i = 0; i < 32; i++) {
    await Promise.all(Array.from({ length: 32 }, (_, j) => mkdir(join(root, `group-${i}`, `leaf-${j}`), { recursive: true })));
  }
  const search = createWorkspaceCapabilities().find(c => c.name === 'search' || c.name === 'workspace.search');
  await measure('search, root hit before 1056 directories, maxMatches=1', async () => {
    const result = await search.execute({ pattern: 'needle', path: 'tree', maxMatches: 1 }, { workspace, signal });
    assert.equal(result.matches, 'tree/index.txt:1: needle\n');
  });
  const { createStyler, resolveSkin } = await load('tui/index.js');
  const { LineEditor } = await load('tui/term/keys.js');
  const { initialView } = await load('shared/view/index.js');
  const { renderLiveRegion } = await load('tui/ui/inline-render.js');
  const skin = resolveSkin({}, { NO_COLOR: '1' });
  const styler = createStyler(skin, { NO_COLOR: '1' });
  const editor = new LineEditor();
  editor.set('任务 abc '.repeat(300));
  const view = initialView();
  await measure('inline redraw, 2100-character input', () => {
    const region = renderLiveRegion(view, skin, styler, 100, { editor, frame: 0, toast: '', ctrlCArmed: false, canStart: true });
    assert.ok(region.lines[region.cursor.row].endsWith('任务 abc '));
  });
  const { LlmRunner } = await load('runners/llm-loop/index.js');
  let requests = 0;
  let firstResult, repeatedResult;
  const runner = new LlmRunner({ complete: async ({ messages }) => {
    requests++;
    if (requests === 3) {
      const resultFor = id => messages.find(m => m.role === 'tool' && m.toolCallId === id)?.content;
      firstResult = resultFor('s1');
      repeatedResult = resultFor('s2');
    }
    const toolCalls = requests < 3
      ? [{ name: search.name, id: `s${requests}`, arguments: '{"pattern":"row"}' }]
      : [{ name: 'send', id: 'report', arguments: '{"to":"user","content":"done"}' },
         { name: 'sleep', id: 'end', arguments: '{}' }];
    return { message: { role: 'assistant', content: null, toolCalls } };
  } }, { maxSteps: 3 });
  // Keep the payload constant while exercising real grants, wire folding and wake termination.
  const probe = new Runtime({ workspace, runner, limits: { maxDeadlockWakeups: 0 },
    capabilities: [...createOrgCapabilities(), { ...search, execute: async () => body.slice(0, 16000) }],
  });
  await probe.start({ ...base, name: 'probe', capabilities: [search.name, 'send', 'sleep'].map(name => ({ name, delegable: false })) });
  const result = await probe.run();
  assert.equal(result.status, 'completed', result.reason);
  assert.equal(requests, 3);
  assert.equal(firstResult?.length, 16000, 'first search must return the full payload');
  assert.ok(repeatedResult && repeatedResult.length < firstResult.length, 'second search result should be folded');
  console.log(`repeated search, second result on wire: ${repeatedResult.length} chars`);
  const event = JSON.stringify({ type: 'model.retry', timestamp: '2026-01-01T00:00:00Z' }) + '\n';
  await writeFile(join(workspace, 'events.jsonl'), event.repeat(200_000));
  await measure('trace, 200k events', async () => assert.equal((await analyzeRun(workspace)).totals.retries, 200_000));
} finally {
  await rm(workspace, { recursive: true, force: true });
}
