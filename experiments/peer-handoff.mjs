// Prepare or verify a live collaboration probe. Never invokes a model itself.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { analyzeRun, resolveRunDirectory } from '../dist/cli/trace.js';

const [, , action, folder] = process.argv;
if (!folder || !['prepare', 'verify'].includes(action)) {
  throw new Error('Usage: node experiments/peer-handoff.mjs prepare|verify <workspace>');
}
const workspace = resolve(folder);
const csv = factor => 'sku,units\n' + Array.from({ length: 60 }, (_, i) =>
  `K${String(i + 1).padStart(2, '0')},${((i + 1) * factor + 5) % 17}\n`).join('');
const files = { 'east.csv': csv(3), 'west.csv': csv(7) };
if (action === 'prepare') {
  await mkdir(workspace); // Require a new directory; do not overwrite a previous run.
  for (const [name, body] of Object.entries(files)) await writeFile(join(workspace, name), body, { flag: 'wx' });
  console.log('协作验收：east.csv 和 west.csv 是两家店的库存。请组建两个平级成员，分工及名字由你决定。用一次 org.spawn_team，公共能力用 sharedCapabilities 给，入口 stepBack 后不要中转。每人只读自己的一张表，用 org.send 在同伴间直接交接汇总数据，其中一人负责最终交付。允许使用 workspace.shell 做本地统计。最终只需输出 JSON，字段 east 和 west 分别是两店 units 总数，total 是合计，zeroBoth 是两店都为零的 sku 数组。不要改工作区文件。');
} else {
  const dir = await resolveRunDirectory('latest', workspace);
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const report = await analyzeRun(dir);
  console.log({ team: report.team, requests: report.totals.requests, errors: report.totals.errors });
  assert.deepEqual((await readdir(workspace)).filter(p => p !== '.claw').sort(), Object.keys(files));
  for (const [name, body] of Object.entries(files)) assert.equal(await readFile(join(workspace, name), 'utf8'), body);
  const delivery = events.find(e => e.type === 'runtime.complete');
  assert.deepEqual(JSON.parse(delivery.data.output), { east: 486, west: 479, total: 965, zeroBoth: [] });
  const root = state.minions.find(m => m.id === state.rootId);
  const peers = state.minions.filter(m => m.parentId === root.id).map(m => m.id);
  assert.equal(state.minions.length, 3);
  assert.equal(peers.length, 2);
  const launches = events.filter(e => e.type === 'tool.complete' && e.data.name === 'org.spawn_team');
  assert.equal(launches.length, 1, 'one successful team launch');
  const call = root.history.flatMap(m => m.toolCalls ?? []).find(c => c.id === launches[0].data.toolCallId);
  const args = JSON.parse(call.arguments);
  assert.equal(args.stepBack, true);
  assert.ok(args.sharedCapabilities?.length);
  assert.ok(peers.includes(delivery.minionId), 'a peer, not the entry point, must deliver');
  assert.ok(events.some(e => e.type === 'mailbox.send' && peers.includes(e.minionId)
    && e.minionId !== delivery.minionId && e.data.to === delivery.minionId), 'missing direct peer handoff');
  assert.ok(!events.slice(events.indexOf(launches[0]) + 1).some(e => e.minionId === root.id && e.type === 'model.complete'), 'entry resumed after launch');
  console.log('PASS: inventory, workspace, shared grants, direct handoff, peer delivery and sleeping entry');
}
