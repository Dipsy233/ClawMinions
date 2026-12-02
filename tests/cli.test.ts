import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

before(() => {
  execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json'], { cwd: process.cwd() });
  execFileSync(process.execPath, ['scripts/copy-assets.mjs'], { cwd: process.cwd() });
});

test('built CLI uses real local HTTP adapter through file tool and final delivery with transparent per-run ledger', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw); requests.push(request);
    // First request of a run writes; the request after the tool result delivers.
    const write = request.messages.at(-1).role !== 'tool';
    const description = write ? 'Write UTF' : 'Deliver the final result';
    const tool = request.tools.find((candidate: any) => candidate.function.description.includes(description));
    if (!tool) { res.statusCode = 400; res.end(JSON.stringify({ error: 'Fixture could not identify tools by public description' })); return; }
    const args = write ? { path: 'delivery.txt', content: 'offline HTTP artifact' } : { output: 'Offline CLI delivered.' };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `e2e-${requests.length}`, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }] } }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const config = join(dir, 'fixture-config.json');
  await writeFile(config, JSON.stringify({ defaultModel: 'arbitrary-alias', models: { 'arbitrary-alias': { model: 'provider-fixture', baseUrl: `http://127.0.0.1:${address.port}/v1` } }, snapshot: 'noop' }));
  const runCli = async (): Promise<{ code: number; stdout: string; stderr: string }> => {
    const child = spawn(process.execPath, [resolve('dist/cli/index.js'), '--config', config, '--workspace', dir, 'Create an artifact and deliver'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = ''; child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const [code] = await once(child, 'exit');
    return { code, stdout, stderr };
  };
  const first = await runCli();
  const firstLatest = JSON.parse(await readFile(join(dir, '.claw', 'latest.json'), 'utf8'));
  const { code, stdout, stderr } = await runCli();
  assert.equal(first.code, 0, `stdout=${first.stdout}\nstderr=${first.stderr}`);
  assert.equal(code, 0, `stdout=${stdout}\nstderr=${stderr}`);
  assert.match(stdout, /Offline CLI delivered/);
  assert.match(stdout, /Summary: completed \|/);
  assert.match(stdout, /Log: .*run\.log/);
  assert.doesNotMatch(stdout, /"toolDescriptionCharacters"/, 'CLI should write full ledger to summary.json rather than dumping JSON to stdout');
  assert.equal(stderr, '');
  assert.equal(await readFile(join(dir, 'delivery.txt'), 'utf8'), 'offline HTTP artifact');
  assert.equal(requests.length, 4); assert.ok(requests.every(r => r.model === 'provider-fixture'));
  assert.ok(requests[1].messages.some((message: any) => message.role === 'tool' && message.tool_call_id === 'e2e-1'));
  assert.deepEqual((await readdir(join(dir, '.claw', 'runs'))).sort(), [firstLatest.runId, JSON.parse(await readFile(join(dir, '.claw', 'latest.json'), 'utf8')).runId].sort());
  const latest = JSON.parse(await readFile(join(dir, '.claw', 'latest.json'), 'utf8'));
  assert.match(latest.runId, /^\d{4}-/); assert.equal(latest.directory, join(dir, '.claw', 'runs', latest.runId));
  const runLog = await readFile(join(latest.directory, 'run.log'), 'utf8');
  assert.match(runLog, /\[model\.complete\] minion-0/);
  assert.match(runLog, /\[tool\.complete\] minion-0 workspace\.write/);
  assert.match(runLog, /\[runtime\.complete\] minion-0/);
  const state = JSON.parse(await readFile(join(latest.directory, 'state.json'), 'utf8'));
  const summary = JSON.parse(await readFile(join(latest.directory, 'summary.json'), 'utf8'));
  assert.equal(state.status, 'completed'); assert.equal(state.minions.length, 1); assert.equal(state.runId, latest.runId);
  assert.equal(summary.completed, true); assert.equal(summary.usage.totalTokens, 26); assert.equal(summary.toolCalls, 2);
  assert.equal(summary.byModel['arbitrary-alias'].totalTokens, 26);
  assert.equal(summary.modelRequests, 2); assert.equal(summary.requestsByMinion['minion-0'], 2); assert.ok(summary.requestBytes > 0);
  // noop snapshot mode offers no snapshot tools: 6 workspace + 10 org capabilities per request.
  assert.equal(requests[0].tools.length, 16);
  const events = (await readFile(join(latest.directory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(events.some((event: any) => event.type === 'runtime.complete'));
  assert.ok(events.every((event: any) => event.runId === latest.runId));

  // CLI resume continues a completed run with a follow-up instruction and preserves prior history.
  const runSub = async (cliArgs: string[]): Promise<{ code: number; stdout: string; stderr: string }> => {
    const child = spawn(process.execPath, [resolve('dist/cli/index.js'), ...cliArgs], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = ''; child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const [exitCode] = await once(child, 'exit');
    return { code: exitCode, stdout: out, stderr: err };
  };
  const customLog = join(dir, 'logs', 'custom.log');
  const resumed = await runSub(['resume', 'latest', '--config', config, '--workspace', dir, '--log', customLog, 'Refine the artifact']);
  assert.equal(resumed.code, 0, `stdout=${resumed.stdout}\nstderr=${resumed.stderr}`);
  assert.match(resumed.stdout, /Offline CLI delivered/);
  assert.equal(resumed.stderr, '');
  assert.match(await readFile(customLog, 'utf8'), /\[runtime\.complete\] minion-0/);
  const resumedReq = requests.at(-2);
  assert.ok(resumedReq.messages.some((m: any) => /Create an artifact and deliver/.test(m.content ?? '')), 'resumed run must keep prior history');
  assert.ok(resumedReq.messages.some((m: any) => /Refine the artifact/.test(m.content ?? '')), 'resumed run must deliver follow-up instruction');

  // CLI trace outputs terminal swimlane report and generates self-contained HTML.
  const htmlOut = join(dir, 'trace.html');
  const traced = await runSub(['trace', 'latest', '--workspace', dir, '--html', htmlOut]);
  assert.equal(traced.code, 0, `stdout=${traced.stdout}\nstderr=${traced.stderr}`);
  assert.match(traced.stdout, /ClawMinions Trace:/);
  assert.match(traced.stdout, /Swimlanes/);
  assert.match(await readFile(htmlOut, 'utf8'), /<!doctype html>/i);
});

test('CLI checks every alias credential before creating run files', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-preflight-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const variable = `CLAW_TEST_MISSING_${process.pid}`;
  await writeFile(config, JSON.stringify({ defaultModel: 'a', models: { a: { model: 'm', baseUrl: 'http://127.0.0.1:9/v1' }, b: { model: 'm', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: variable } } }));
  const env = { ...process.env }; delete env[variable];
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), '--config', config, '--workspace', dir, 'goal'], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let stderr = ''; child.stderr.on('data', data => stderr += data);
  const [code] = await once(child, 'exit');
  assert.equal(code, 1); assert.match(stderr, new RegExp(`b: environment variable ${variable} is not set`));
  await assert.rejects(access(join(dir, '.claw')), 'no run directory before a passing preflight');
});
