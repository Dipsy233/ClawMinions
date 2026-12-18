import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  OpenAIAdapter,
  PluginRegistry,
  main,
  type ClawConfig,
} from '../../src/index.js';

const baseConfig: ClawConfig = {
  defaultModel: 'worker',
  models: {
    worker: { model: 'test-model' },
  },
};

test('PluginRegistry.setModelFetch chains wrappers, isolates failures, rolls back on setup error, and resets cleanly', async () => {
  const registry = new PluginRegistry();
  const trace: string[] = [];

  await registry.apply(
    {
      id: 'fetch-a',
      name: 'Fetch A',
      setup(api) {
        api.setModelFetch(next => async (input, init) => {
          trace.push('a:before');
          const res = await next(input, init);
          trace.push('a:after');
          return res;
        });
      },
    },
    baseConfig,
    process.cwd(),
  );

  await registry.apply(
    {
      id: 'fetch-b',
      name: 'Fetch B',
      setup(api) {
        api.setModelFetch(next => async (input, init) => {
          trace.push('b:before');
          const res = await next(input, init);
          trace.push('b:after');
          return res;
        });
      },
    },
    baseConfig,
    process.cwd(),
  );

  // Broken plugin registers setModelFetch then throws -> must roll back!
  await assert.rejects(
    registry.apply(
      {
        id: 'fetch-broken',
        name: 'Fetch Broken',
        setup(api) {
          api.setModelFetch(() => async () => {
            trace.push('SHOULD_NOT_RUN');
            return new Response('broken');
          });
          throw new Error('setup boom');
        },
      },
      baseConfig,
      process.cwd(),
    ),
    /setup boom/,
  );

  // Wrapper throwing at buildModelFetch time is isolated and recorded in diagnostics
  await registry.apply(
    {
      id: 'fetch-bad-builder',
      name: 'Fetch Bad Builder',
      setup(api) {
        api.setModelFetch(() => {
          throw new Error('builder boom');
        });
      },
    },
    baseConfig,
    process.cwd(),
  );

  assert.ok(registry.getDescriptor('fetch-a')?.hooks.includes('modelFetch'));
  assert.ok(registry.getDescriptor('fetch-b')?.hooks.includes('modelFetch'));
  assert.equal(registry.getDescriptor('fetch-broken')?.hooks.includes('modelFetch'), false);

  const baseFetch = (async () => {
    trace.push('base');
    return new Response('ok');
  }) as unknown as typeof globalThis.fetch;

  const wrapped = registry.buildModelFetch(baseFetch, baseConfig);
  const res = await wrapped('https://example.com/v1/chat/completions');
  assert.equal(await res.text(), 'ok');
  assert.deepEqual(trace, ['b:before', 'a:before', 'base', 'a:after', 'b:after']);
  assert.ok(
    registry.getDescriptor('fetch-bad-builder')?.diagnostics.some(d => d.level === 'error' && d.message.includes('builder boom')),
  );

  await registry.reset();
  const restored = registry.buildModelFetch(baseFetch, baseConfig);
  assert.equal(restored, baseFetch);
});

test('OpenAIAdapter uses custom fetch for both non-streaming and streaming SSE requests and preserves fetch across setModels', async t => {
  const seenHeaders: Array<string | null> = [];
  const server = createServer(async (req, res) => {
    seenHeaders.push(req.headers['x-custom-proxy'] as string ?? null);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean };
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
      await new Promise(r => setTimeout(r, 15));
      res.write('data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'non-stream-ok' } }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const routedUrls: string[] = [];
  const customFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    routedUrls.push(url);
    const headers = new Headers(init?.headers);
    headers.set('x-custom-proxy', 'yes');
    return globalThis.fetch(input, { ...init, headers });
  };

  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  const adapter = new OpenAIAdapter(
    {
      streamed: { model: 'm1', baseUrl, stream: true },
      plain: { model: 'm2', baseUrl, stream: false },
    },
    { fetch: customFetch },
  );

  // Non-streaming request
  const r1 = await adapter.complete({
    model: 'plain',
    system: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    capabilities: [],
  });
  assert.equal(r1.message.content, 'non-stream-ok');

  // Calling setModels without `fetch` must preserve customFetch
  adapter.setModels(
    {
      streamed: { model: 'm1', baseUrl, stream: true },
      plain: { model: 'm2', baseUrl, stream: false },
    },
    { maxRetries: 1 },
  );

  // Streaming SSE request
  const deltas: string[] = [];
  const r2 = await adapter.complete({
    model: 'streamed',
    system: 'sys',
    messages: [{ role: 'user', content: 'stream' }],
    capabilities: [],
    onDelta: d => { if (d.text) deltas.push(d.text); },
  });
  assert.equal(r2.message.content, 'hello');
  assert.deepEqual(deltas, ['hel', 'lo']);
  assert.equal(routedUrls.length, 2);
  assert.deepEqual(seenHeaders, ['yes', 'yes']);
});

test('CLI plugin setModelFetch intercepts URLs selectively and restores default fetch when disabled/reloaded', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-modelfetch-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const ws = join(root, 'ws');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'plugins', 'fetch-tagger'), { recursive: true });
  await mkdir(ws, { recursive: true });

  const seenViaPlugin: Array<string | null> = [];
  let reqIdx = 0;
  const server = createServer((req, res) => {
    seenViaPlugin.push((req.headers['x-fetch-plugin'] as string) ?? null);
    reqIdx += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    // Odd requests call send(to:['user'], yield:true); even requests (if any) reply plain text to sleep.
    const callSend = reqIdx % 2 === 1;
    res.end(JSON.stringify({
      choices: [{
        message: callSend
          ? {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_send_${reqIdx}`,
                type: 'function',
                function: { name: 'send', arguments: JSON.stringify({ to: ['user'], content: 'ok', yield: true }) },
              }],
            }
          : { role: 'assistant', content: 'done' },
      }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  await writeFile(join(globalDir, 'models', 'default.json'), JSON.stringify({
    name: 'Local',
    defaultModel: 'worker',
    models: {
      worker: { model: 'local-v1', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false },
    },
  }), 'utf8');

  await writeFile(join(globalDir, 'plugins', 'fetch-tagger', 'package.json'), JSON.stringify({
    name: 'Fetch Tagger',
    version: '1.0.0',
    clawminions: { plugin: './index.mjs' },
  }), 'utf8');
  await writeFile(join(globalDir, 'plugins', 'fetch-tagger', 'index.mjs'), `
    export default {
      name: 'Fetch Tagger',
      setup(api) {
        api.setModelFetch((defaultFetch) => async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('x-fetch-plugin', 'active-v1');
          return defaultFetch(input, { ...init, headers });
        });
      },
    };
  `, 'utf8');

  const prevDir = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevDir;
  });

  const runOneGoal = async (bridge: Parameters<NonNullable<Parameters<typeof main>[1]>['tui']>[0], goal: string) => {
    await new Promise<void>(resolveDone => {
      const unsub = bridge.onEvent(ev => {
        if (ev.type === 'runtime.complete') {
          unsub();
          resolveDone();
        }
      });
      void bridge.startNewSession?.(goal);
    });
  };

  const exitCode = await main(['--workspace', ws], {
    isTTY: true,
    tui: async bridge => {
      const desc = bridge.getResourceStatus?.().plugins.find(p => p.id === 'fetch-tagger');
      assert.ok(desc?.hooks.includes('modelFetch'));

      // 1. With plugin enabled, request carries header injected by setModelFetch
      await runOneGoal(bridge, 'First run');
      // 2. Disable plugin -> syncAdapterChain restores default globalThis.fetch
      await bridge.toggleResource?.('plugin', 'fetch-tagger', false);
      await runOneGoal(bridge, 'Second run');
    },
  });

  assert.equal(exitCode, 0);
  assert.ok(seenViaPlugin.length >= 2);
  assert.equal(seenViaPlugin[0], 'active-v1');
  assert.equal(seenViaPlugin[seenViaPlugin.length - 1], null);
});
