// Prepare or verify a live collaboration probe. Never invokes a model itself.
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { analyzeRun, resolveRunDirectory } from '../dist/cli/trace.js';

const [, , action, folder] = process.argv;
if (!folder || !['prepare', 'verify', 'prepare-seeded', 'verify-seeded'].includes(action)) {
  throw new Error('Usage: node experiments/peer-handoff.mjs prepare[-seeded]|verify[-seeded] <workspace>');
}
const workspace = resolve(folder);
const seeded = action.endsWith('-seeded');
const csv = factor => 'sku,units\n' + Array.from({ length: seeded ? 12 : 60 }, (_, i) =>
  `K${String(i + 1).padStart(2, '0')},${seeded && i === 6 ? 0 : ((i + 1) * factor + 5) % 17}\n`).join('');
const files = { 'east.csv': csv(3), 'west.csv': csv(7) };
if (seeded) files['scope.txt'] = 'Only count SKUs K03 through K09 inclusive. Ignore all others.\n';
if (action.startsWith('prepare')) {
  await mkdir(workspace); // Require a new directory; do not overwrite a previous run.
  for (const [name, body] of Object.entries(files)) await writeFile(join(workspace, name), body, { flag: 'wx' });
  if (seeded) {
    console.log('库存交接验收：入口和所有成员一律禁止调用 workspace.*，包括建队前的检查和读取。入口直接用一次 org.spawn_team 创建两名平级成员。顶层 seedFiles 预载共同统计口径 scope.txt，个人 seedFiles 各预载 east.csv 或 west.csv 中的一张，分别统计本店 units 合计和为零的 SKU。用 sharedCapabilities 授予 org.send，成员直接交接数据，由其中一名成员给用户交付。入口 stepBack 后不再参与。最终只输出 JSON：east、west 为按口径计算的各店合计，total 为两店之和，zeroBoth 为范围内两店均为零的 SKU 数组。');
  } else console.log('协作验收：east.csv 和 west.csv 是两家店的库存。请组建两个平级成员，分工及名字由你决定。用一次 org.spawn_team，公共能力用 sharedCapabilities 给，入口 stepBack 后不要中转。每人只读自己的一张表，用 org.send 在同伴间直接交接汇总数据，其中一人负责最终交付。允许使用 workspace.shell 做本地统计。最终只需输出 JSON，字段 east 和 west 分别是两店 units 总数，total 是合计，zeroBoth 是两店都为零的 sku 数组。不要改工作区文件。');
} else {
  const dir = await resolveRunDirectory('latest', workspace);
  const state = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'));
  const events = (await readFile(join(dir, 'events.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  const report = await analyzeRun(dir);
  console.log({ team: report.team, requests: report.totals.requests, errors: report.totals.errors });
  assert.deepEqual((await readdir(workspace)).filter(p => p !== '.claw').sort(), Object.keys(files).sort());
  for (const [name, body] of Object.entries(files)) assert.equal(await readFile(join(workspace, name), 'utf8'), body);
  const delivery = events.find(e => e.type === 'runtime.complete');
  const expected = seeded
    ? { east: 14 + 0 + 3 + 6 + 0 + 12 + 15, west: 9 + 16 + 6 + 13 + 0 + 10 + 0, total: 104, zeroBoth: ['K07'] }
    : { east: 486, west: 479, total: 965, zeroBoth: [] };
  assert.deepEqual(JSON.parse(delivery.data.output), expected);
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
  if (seeded) {
    const paths = refs => refs.map(ref => typeof ref === 'string' ? ref : ref.path);
    assert.deepEqual(paths(args.seedFiles), ['scope.txt']);
    assert.deepEqual(args.members.map(m => paths(m.seedFiles)).sort(), [['east.csv'], ['west.csv']]);
    for (const peer of state.minions.filter(m => peers.includes(m.id))) {
      assert.ok(peer.initialMessage.includes(files['scope.txt'].trim()));
      assert.equal((peer.initialMessage.match(/--- (east|west)\.csv /g) ?? []).length, 1);
    }
    assert.ok(!events.some(e => e.type.startsWith('tool.') && e.data?.name?.startsWith('workspace.')), 'unexpected workspace call');
  }
  assert.ok(peers.includes(delivery.minionId), 'a peer, not the entry point, must deliver');
  assert.ok(events.some(e => e.type === 'mailbox.send' && peers.includes(e.minionId)
    && e.minionId !== delivery.minionId && e.data.to === delivery.minionId), 'missing direct peer handoff');
  assert.ok(!events.slice(events.indexOf(launches[0]) + 1).some(e => e.minionId === root.id && e.type === 'model.complete'), 'entry resumed after launch');
  console.log('PASS: inventory, workspace, shared grants, direct handoff, peer delivery and sleeping entry');
}
