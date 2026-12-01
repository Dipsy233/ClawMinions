import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

before(() => {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { cwd: process.cwd() });
  execFileSync(process.execPath, ['scripts/copy-assets.mjs'], { cwd: process.cwd() });
});

test('built CLI uses real local HTTP adapter through file tool and final delivery with transparent ledger', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); requests.push(request);
    const description = requests.length === 1 ? 'Write UTF' : 'Deliver the final result';
    const tool = request.tools.find((candidate: any) => candidate.function.description.includes(description));
    if (!tool) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Fixture could not identify tools by public description' })); return; }
    const args = requests.length === 1 ? { path: 'delivery.txt', content: 'offline HTTP artifact' } : { output: 'Offline CLI delivered.' };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `e2e-${requests.length}`, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const config = join(dir, 'fixture-config.json');
  await writeFile(config, JSON.stringify({ defaultModel: 'arbitrary-alias', models: { 'arbitrary-alias': { model: 'provider-fixture', baseUrl: `http://127.0.0.1:${address.port}/v1` } }, snapshot: 'noop' }));
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), '--config', config, '--workspace', dir, 'Create an artifact and deliver'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = ''; child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `stdout=${stdout}\nstderr=${stderr}`); assert.match(stdout, /Offline CLI delivered/); assert.equal(stderr, '');
  assert.equal(await readFile(join(dir, 'delivery.txt'), 'utf8'), 'offline HTTP artifact');
  assert.equal(requests.length, 2); assert.ok(requests.every(r => r.model === 'provider-fixture'));
  assert.ok(requests[1].messages.some((message: any) => message.role === 'tool' && message.tool_call_id === 'e2e-1'));
  const state = JSON.parse(await readFile(join(dir, '.claw', 'state.json'), 'utf8'));
  const summary = JSON.parse(await readFile(join(dir, '.claw', 'summary.json'), 'utf8'));
  assert.equal(state.status, 'completed'); assert.equal(state.minions.length, 1);
  assert.equal(summary.completed, true); assert.equal(summary.usage.totalTokens, 26); assert.equal(summary.toolCalls, 2);
  assert.equal(summary.byModel['arbitrary-alias'].totalTokens, 26);
  const events = (await readFile(join(dir, '.claw', 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some((event: any) => event.type === 'runtime.complete'));
});
