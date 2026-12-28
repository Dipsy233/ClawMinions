import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { openBackend } from '../../src/backend/index.js';
import { connectMcpCapabilities } from '../../src/capabilities/mcp/index.js';
import {
  createSkillCapability, discoverSkills, formatSkillUserPrompt, isModelSkill,
} from '../../src/capabilities/skills/index.js';
import type { CapabilityContext } from '../../src/core/types/index.js';
import { createPluginScaffold } from '../../src/host/index.js';

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'claw-ext-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function endpoint(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}/mcp`;
}

const ctx = { signal: new AbortController().signal } as CapabilityContext;

test('MCP reads matching multiline SSE without EOF and cancels pending requests on close', { timeout: 15_000 }, async t => {
  const deletes: string[] = [];
  let onCall!: () => void;
  const callStarted = new Promise<void>(resolve => { onCall = resolve; });
  const url = await endpoint(t, async (req, res) => {
    if (req.method === 'DELETE') {
      deletes.push(String(req.headers['mcp-session-id']));
      res.writeHead(204).end();
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { method, id } = JSON.parse(raw);
    if (method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'test-session');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
    } else if (method === 'notifications/initialized') {
      res.writeHead(202).write('accepted'); // no EOF; notification has no JSON-RPC response
    } else if (method === 'tools/list') {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.write(': keepalive\r\ndata: {"id":999,"result":{"tools":[]}}\r\n\r\n');
      res.write(`data: {"jsonrpc":"2.0","id":${id},"method":"ping"}\r\n\r\n`);
      res.write(`data: {"jsonrpc":"2.0","id":${id},\r`);
      setImmediate(() => res.write('\ndata: "result":{"tools":[{"name":"probe"}]}}\r\n\r\n'));
    } else if (method === 'tools/call') {
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(': still working\n\n');
      onCall();
    }
  });
  const session = await connectMcpCapabilities({ stream: { url, timeoutMs: 5_000 } });
  try {
    assert.equal(session.capabilities[0]?.name, 'mcp__stream__probe');
    const rejected = assert.rejects(session.capabilities[0]!.execute({}, ctx), /closed|abort/i);
    await callStarted;
    const closing = session.close();
    assert.equal(session.close(), closing);
    await Promise.all([closing, rejected]);
    assert.deepEqual(deletes, ['test-session']);
  } finally {
    await session.close();
  }
});

test('MCP rejects a different JSON response id and observes abort during initialized notification', async t => {
  const controller = new AbortController();
  let wrongId = true;
  const url = await endpoint(t, async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { method, id } = JSON.parse(raw);
    if (method === 'notifications/initialized') {
      controller.abort();
      return;
    }
    res.end(JSON.stringify({ id: wrongId ? id + 1 : id, result: {} }));
  });
  const servers = { mock: { url, timeoutMs: 5_000 } };
  await assert.rejects(connectMcpCapabilities(servers), /no JSON-RPC response for initialize/);
  wrongId = false;
  await assert.rejects(connectMcpCapabilities(servers, { signal: controller.signal }), /abort/i);
});

test('MCP stdio accepts split Content-Length and NDJSON, rejects an oversized declaration', async () => {
  const script = String.raw`
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      if (method === 'initialize') {
        const body = JSON.stringify({ id, result: { label: '中文' } });
        process.stdout.write('Content-Len');
        setImmediate(() => process.stdout.write('gth: ' + Buffer.byteLength(body) + '\r\nContent-Type: application/json\r\n\r\n' + body));
      } else if (method === 'tools/list') {
        process.stdout.write(JSON.stringify({ id, method: 'ping' }) + '\n');
        process.stdout.write(JSON.stringify({ id, result: { tools: [{ name: 'lookup' }] } }) + '\n');
      } else {
        process.stdout.write('Content-Length: 999999999\r\n\r\n');
      }
    });`;
  const session = await connectMcpCapabilities({ pipe: { command: process.execPath, args: ['-e', script], timeoutMs: 5_000 } });
  try {
    assert.equal(session.capabilities[0]?.name, 'mcp__pipe__lookup');
    await assert.rejects(session.capabilities[0]!.execute({}, ctx), /Invalid MCP Content-Length/);
  } finally {
    await session.close();
  }
});

test('manual-only skills stay available explicitly but not via model lookup, aliases or suggestions', async t => {
  const dir = await tempDir(t);
  await writeFile(join(dir, 'manual.md'), '---\ndescription: Run explicitly\ndisable-model-invocation: true\n---\nManual instructions');
  await writeFile(join(dir, 'auto.md'), '---\ndescription: Automatic\n---\nAuto instructions');
  const { skills } = await discoverSkills({ globalDir: dir });
  const manual = skills.find(s => s.name === 'manual')!;
  assert.match(await formatSkillUserPrompt(manual), /Manual instructions/);
  assert.deepEqual(skills.filter(isModelSkill).map(s => s.name), ['auto']);
  const tool = createSkillCapability(() => skills);
  await assert.rejects(tool.execute({ name: 'MANUAL' }, ctx), /Available: auto$/);
  await assert.rejects(tool.execute({ name: 'unknown' }, ctx), /Available: auto$/);
  assert.equal((await tool.execute({ name: 'AUTO' }, ctx) as { instructions: string }).instructions, 'Auto instructions');
  skills.find(s => s.name === 'auto')!.enabled = false;
  await assert.rejects(tool.execute({ name: 'auto' }, ctx), /not found/);
});

test('competing plugin scaffolds have one winner and leave its entry loadable', async t => {
  const projectDir = await tempDir(t);
  const create = () => createPluginScaffold({ id: 'sample', scope: 'project', name: "Writer's Notes" }, { projectDir });
  const results = await Promise.allSettled([create(), create()]);
  const winner = results.find(r => r.status === 'fulfilled');
  const duplicate = results.find(r => r.status === 'rejected');
  assert.ok(winner && duplicate);
  assert.match(String(duplicate.reason), /already exists/);
  const { entryPath, directory } = winner.value;
  assert.equal(JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')).name, "Writer's Notes");
  assert.equal((await import(pathToFileURL(entryPath).href)).default.name, "Writer's Notes");
});

test('resource mutations serialize across reloads, drain before shutdown and reject after close', { timeout: 15_000 }, async t => {
  const workspace = await tempDir(t);
  const configPath = join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify({ defaultModel: 'a', models: { a: { model: 'mock' } } }));
  const events: string[] = [];
  let generation = 0;
  const backend = await openBackend({
    workspace, configPath, deferPreflight: true,
    plugins: [{ name: 'lifecycle', async setup() {
      const current = ++generation;
      events.push(`start ${current}`);
      await new Promise(resolve => setImmediate(resolve));
      events.push(`ready ${current}`);
      return () => { events.push(`dispose ${current}`); };
    } }],
  });
  try {
    const reload = () => backend.bridge.reloadResources!();
    const [, , , limits] = await Promise.all([
      reload(),
      assert.rejects(backend.bridge.runPluginCommand!('missing', '', () => {}), /Unknown plugin command/),
      reload(),
      backend.bridge.updateLimitsConfig!({ maxSteps: 42 }),
      backend.close(),
    ]);
    assert.equal(limits.maxSteps, 42);
    assert.deepEqual(events, [
      'start 1', 'ready 1', 'start 2', 'ready 2', 'dispose 1', 'start 3', 'ready 3', 'dispose 2', 'dispose 3',
    ]);
    await assert.rejects(reload(), /closed/i);
  } finally {
    await backend.close();
  }
});
