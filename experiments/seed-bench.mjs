// Compare built runtimes on identical individual seedFiles, without model calls or scheduler time.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const builds = [new URL('../dist/index.js', import.meta.url)];
if (process.argv[2]) builds.push(pathToFileURL(resolve(process.argv[2], 'dist/index.js')));
const modules = await Promise.all(builds.map(url => import(url.href)));
const workspace = await mkdtemp(join(tmpdir(), 'claw-seed-'));
const refs = ['a.txt', 'b.txt', 'c.txt'];
const body = 'shared input\n'.repeat(120);
const signal = new AbortController().signal;
async function launch({ Runtime, WorkspaceTracker, createOrgCapabilities }, count) {
  const capabilities = createOrgCapabilities(undefined, { tracker: new WorkspaceTracker() });
  const runtime = new Runtime({ workspace, capabilities, runner: { run: async () => assert.fail('unexpected wake') } });
  const root = await runtime.start({ name: 'root', model: 'm', instructions: 'start', capabilities: [{ name: 'org.spawn_team', delegable: true }] });
  const members = Array.from({ length: count }, (_, i) => ({ name: `m${i}`, model: 'm', instructions: 'read', capabilities: [], seedFiles: refs }));
  const spawn = capabilities.find(c => c.name === 'org.spawn_team');
  const start = performance.now();
  await spawn.execute({ members }, { minionId: root.id, workspace, runtime, signal, emit() {} });
  const elapsed = performance.now() - start;
  for (const member of members) {
    const text = runtime.get(member.name).initialMessage;
    assert.equal(text.split('120| shared input').length, refs.length + 1);
  }
  return elapsed;
}
try {
  await Promise.all(refs.map(name => writeFile(join(workspace, name), body)));
  for (const count of [1, 4, 12]) {
    const samples = modules.map(() => []);
    for (let round = 0; round < 23; round++) {
      for (let i = 0; i < modules.length; i++) {
        const index = (i + round) % modules.length;
        const elapsed = await launch(modules[index], count);
        if (round >= 2) samples[index].push(elapsed);
      }
    }
    const medians = samples.map(values => values.sort((a, b) => a - b)[10]);
    console.log(`${count} members: median ${medians.map(n => n.toFixed(2)).join(' vs ')} ms${medians.length > 1 ? ` (${(medians[1] / medians[0]).toFixed(2)}x)` : ''}`);
  }
} finally {
  await rm(workspace, { recursive: true, force: true });
}
