import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBackend } from '../../src/backend/index.js';
import { main } from '../../src/cli/index.js';
import type {
  ResourceStatusSummary,
} from '../../src/backend/contracts.js';

test('backend preserves plugin origins, manifest IDs and layered config across reloads', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-plugin-sources-'));
  const previous = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = join(workspace, 'home');
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = previous;
    await rm(workspace, { recursive: true, force: true });
  });
  const configPath = join(workspace, 'config.json');
  const cliPath = join(workspace, 'cli.mjs');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'local', models: { local: { model: 'mock' } }, plugins: ['./configured.mjs'],
  }));
  await writeFile(join(workspace, 'configured.mjs'), 'export default { name: "configured", setup() {} };');
  await writeFile(cliPath, 'export default { id: " cli-id ", name: "CLI", setup() {} };');
  const values: unknown[] = [];
  const backend = await openBackend({
    workspace, configPath, deferPreflight: true, pluginPaths: [cliPath],
    plugins: [() => {}, {
      id: ' local-id ', name: 'Local',
      configSchema: { fields: [{ key: 'level', type: 'number', label: 'Level', default: 1 }] },
      setup(api) { values.push(api.getConfig().level); },
    }],
  });
  try {
    const { bridge } = backend;
    const { resources } = await bridge.updatePluginConfig!(' local-id ', 'project', { level: 2 });
    assert.deepEqual(values, [1, 2]);
    assert.deepEqual((await bridge.getPluginConfig!('local-id')).project, { level: 2 });
    assert.deepEqual(resources.plugins.map(p => [p.id, p.source, p.entryPath]), [
      ['configured', 'config', join(workspace, 'configured.mjs')],
      ['cli-id', 'cli', cliPath],
      ['inline-1', 'inline', '<inline:inline-1>'],
      ['local-id', 'inline', '<inline:local-id>'],
    ]);
    assert.equal(resources.plugins.at(-1)?.hasProjectConfig, true);
  } finally {
    await backend.close();
  }
});

function startMockLlmServer() {
  const requests: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const parsed = JSON.parse(raw) as { messages: Array<{ role: string; content: unknown }> };
    requests.push(parsed);
    const idx = requests.length;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: `done-${idx}`,
            type: 'function',
            function: {
              name: 'send',
              arguments: JSON.stringify({ to: 'user', content: `Reply ${idx}` }),
            },
          }, {
            id: `sleep-${idx}`,
            type: 'function',
            function: { name: 'sleep', arguments: '{}' },
          }],
        },
      }],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    }));
  });
  return { server, requests };
}

test('toggleResource(skill), reloadResources, plugin setLimits, and exportTraceReport(runId) work across detached liveSessions', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-wave1-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'skills', 'alpha-skill'), { recursive: true });
  await mkdir(workspace, { recursive: true });

  const { server, requests } = startMockLlmServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  const profilePath = join(globalDir, 'models', 'default.json');
  await writeFile(profilePath, JSON.stringify({
    name: 'Default',
    defaultModel: 'fast',
    models: {
      fast: {
        model: 'mock-fast',
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
        stream: false,
        inputCostPerMillion: 1,
        outputCostPerMillion: 1,
      },
    },
  }, null, 2), 'utf8');

  await writeFile(
    join(globalDir, 'skills', 'alpha-skill', 'SKILL.md'),
    '---\nname: alpha-skill\ndescription: Alpha skill description\n---\nFollow alpha steps.\n',
    'utf8',
  );

  const prevGlobalDir = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevGlobalDir === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevGlobalDir;
  });

  let runIdA = '';
  let runIdB = '';
  let traceOutA = '';

  const exitCode = await main(['--workspace', workspace], {
    isTTY: true,
    plugins: [{
      name: 'limits-cmd-plugin',
      setup(api) {
        api.addCommand({
          name: 'set-conc',
          description: 'Set maxConcurrent via plugin command',
          execute(_args, ctx) {
            ctx.setLimits({ limits: { maxConcurrent: 2, maxTokens: 555_000 } });
            return 'ok';
          },
        });
      },
    }],
    tui: async bridge => {
      const waitForIdle = async (runId: string): Promise<void> => {
        for (let i = 0; i < 100; i++) {
          if (!bridge.listActiveRunIds!().includes(runId)) return;
          await new Promise(r => setTimeout(r, 20));
        }
        throw new Error(`Timed out waiting for run ${runId} to finish`);
      };

      // Launch two detached sessions (activeSession remains undefined, matching desktop stateless mode)
      runIdA = String(await bridge.startGoal!('Task A', { detached: true }));
      await waitForIdle(runIdA);
      runIdB = String(await bridge.startGoal!('Task B', { detached: true }));
      await waitForIdle(runIdB);
      assert.ok(runIdA && runIdB && runIdA !== runIdB);

      // 1. Both default entries can use and delegate the skill.
      for (const request of [requests[0]!, requests[1]!]) {
        const prompt = String(request.messages[0]!.content);
        assert.match(prompt, /Delegable capabilities:.*\bskill\b/);
        assert.match(prompt, /Available skills:.*alpha-skill/);
      }

      // Disable alpha-skill via toggleResource -> must propagate to detached liveSessions
      const enabledAfterToggle = await bridge.toggleResource!('skill', 'alpha-skill', false);
      assert.equal(enabledAfterToggle, false);

      await bridge.continueRun('Follow-up A after disabling skill', { runId: runIdA, detached: true });
      await waitForIdle(runIdA);
      const reqA2 = requests.at(-1)!;
      assert.doesNotMatch(String(reqA2.messages[0]!.content), /alpha-skill/, 'toggleResource must update detached liveSession runtime');

      // 2. Update limits + model pricing on disk and call reloadResources() -> must propagate to all liveSessions
      const snapBBefore = await bridge.getRunSnapshot!(runIdB);
      const summaryBBefore = JSON.parse(await readFile(join(snapBBefore.runDir, 'summary.json'), 'utf8')) as { estimatedCost?: number | null };
      const costBefore = summaryBBefore.estimatedCost ?? 0;

      await writeFile(join(globalDir, 'limits.json'), JSON.stringify({
        limits: { maxConcurrent: 3, maxTokens: 123_456 },
      }, null, 2), 'utf8');
      await writeFile(profilePath, JSON.stringify({
        name: 'Default',
        defaultModel: 'fast',
        models: {
          fast: {
            model: 'mock-fast',
            baseUrl: `http://127.0.0.1:${address.port}/v1`,
            stream: false,
            inputCostPerMillion: 10_000,
            outputCostPerMillion: 20_000,
          },
        },
      }, null, 2), 'utf8');

      const reloaded = await bridge.reloadResources!();
      assert.equal(reloaded.activeProfileId, 'default');

      await bridge.continueRun('Follow-up B after reloadResources', { runId: runIdB, detached: true });
      await waitForIdle(runIdB);
      const snapB = await bridge.getRunSnapshot!(runIdB);
      const snapLimitsB = (snapB.state?.limits ?? {}) as Record<string, unknown>;
      assert.equal(snapLimitsB.maxTokens, 123_456, 'reloadResources must update limits on detached liveSessions');
      assert.equal(snapLimitsB.maxConcurrent, 3);
      const summaryB = JSON.parse(await readFile(join(snapB.runDir, 'summary.json'), 'utf8')) as { pricingConfigured?: boolean; estimatedCost?: number | null };
      assert.equal(summaryB.pricingConfigured, true);
      // Turn 2 cost at $10k/$20k per 1M for 100 in / 20 out = $1.00 + $0.40 = $1.40 (far above initial $0.00012)
      assert.ok(
        typeof summaryB.estimatedCost === 'number' && summaryB.estimatedCost - costBefore > 1.0,
        `reloadResources must update telemetry pricing on detached liveSessions (delta=${(summaryB.estimatedCost ?? 0) - costBefore})`,
      );

      // 3. Plugin command setLimits updates limits across all liveSessions + adapter
      await bridge.runPluginCommand!('set-conc', '', () => {});
      assert.equal(bridge.getLimitsConfig!().limits?.maxConcurrent, 2);
      assert.equal(bridge.getLimitsConfig!().limits?.maxTokens, 555_000);
      await bridge.continueRun('Follow-up A after plugin setLimits', { runId: runIdA, detached: true });
      await waitForIdle(runIdA);
      const snapA = await bridge.getRunSnapshot!(runIdA);
      assert.equal(((snapA.state?.limits ?? {}) as Record<string, unknown>).maxTokens, 555_000);

      // 4. exportTraceReport exports explicitly specified runIdA (not latest runIdB)
      traceOutA = await bridge.exportTraceReport!(undefined, runIdA);
      assert.ok(traceOutA.includes(runIdA), `expected trace path to point to ${runIdA}, got ${traceOutA}`);
      assert.ok(existsSync(traceOutA));
      const html = await readFile(traceOutA, 'utf8');
      assert.match(html, new RegExp(runIdA));
    },
  });

  assert.equal(exitCode, 0);
});

test('--max-tokens survives reload and unrelated settings writes without leaking to disk', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-reload-budget-'));
  const workspace = join(root, 'ws');
  const home = join(root, 'home');
  await mkdir(workspace);
  await mkdir(join(home, 'models'), { recursive: true });
  await writeFile(join(home, 'models', 'test.json'), JSON.stringify({ models: { fast: { model: 'offline' } } }));
  const previous = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  for (const cap of [10000, 0]) {
    const global = join(home, 'limits.json');
    await writeFile(global, JSON.stringify({ limits: { maxTokens: 20000, warnTokens: 7000 } }));
    const code = await main(['--workspace', workspace, '--max-tokens', String(cap)], {
      isTTY: true,
      tui: async bridge => {
        const project = { persist: true, scope: 'project' } as const;
        assert.equal(bridge.getLimitsConfig!().limits?.maxTokens, cap);
        await writeFile(global, JSON.stringify({ limits: { maxTokens: 30000, maxConcurrent: 2 } }));
        await bridge.reloadResources!();
        const loaded = bridge.getLimitsConfig!().limits!;
        assert.equal(loaded.maxTokens, cap);
        assert.equal(loaded.warnTokens, cap ? 8000 : 0);
        assert.equal(loaded.maxConcurrent, 2);
        const updated = await bridge.updateLimitsConfig!({ maxSteps: 7 }, project);
        assert.equal(updated.limits?.maxTokens, cap);
        assert.deepEqual((await bridge.getLimitsSettings!()).project, { maxSteps: 7 });
        const changed = await bridge.updateLimitsConfig!({ limits: { maxTokens: 1000 } }, project);
        assert.equal(changed.limits?.maxTokens, 1000);
        await bridge.reloadResources!();
        assert.equal(bridge.getLimitsConfig!().limits?.warnTokens, 800);
        await bridge.updateLimitsConfig!({}, { ...project, reset: true });
        assert.equal(bridge.getLimitsConfig!().limits?.maxTokens, 30000);
      },
    });
    assert.equal(code, 0);
  }
});

test('explicit MCP status respects disabled servers', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-mcp-disabled-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const configPath = join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'local', models: { local: { model: 'mock' } },
    mcpServers: { off: { command: 'unused', enabled: false } },
  }));
  const backend = await openBackend({ workspace, configPath, deferPreflight: true });
  try {
    assert.deepEqual(backend.bridge.getResourceStatus!().mcp, [{
      name: 'off', source: 'config', enabled: false, connected: false, toolCount: 0, bundle: 'off',
    }]);
  } finally {
    await backend.close();
  }
});

test('a reload superseding deferred MCP startup publishes only the replacement status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-mcp-replace-'));
  const workspace = join(root, 'ws');
  const home = join(root, 'home');
  const previous = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(workspace);
  await mkdir(home);
  const file = join(home, 'mcp.json');
  await writeFile(file, JSON.stringify({ url: 'http://localhost/mcp' }));
  const started = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', (_url: string, { signal }: RequestInit) => new Promise<Response>((_, reject) => {
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    started.resolve();
  }));
  const backend = await openBackend({ workspace, deferPreflight: true, deferMcp: true });
  const updates: ResourceStatusSummary['mcp'][] = [];
  try {
    await started.promise;
    backend.bridge.onResourcesChange!(resources => updates.push(resources.mcp));
    await rm(file);
    await backend.bridge.reloadResources!();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(updates, [[]]);
  } finally {
    await backend.close();
  }
});

test('deferMcp: true emits TUI ready immediately and fires onResourcesChange when MCP connects in background', { timeout: 15000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-wave1-defer-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'mcp'), { recursive: true });
  await mkdir(workspace, { recursive: true });

  // Slow mock HTTP MCP server (delays initialize by 350ms so we can assert non-blocking startup)
  const mcpServer = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw) as { id?: number | string; method: string };
    if (msg.method === 'initialize') {
      await new Promise(r => setTimeout(r, 350));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'slow-mcp', version: '1.0.0' },
        },
      }));
      return;
    }
    if (msg.method === 'tools/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [{
            name: 'ping_tool',
            description: 'Ping',
            inputSchema: { type: 'object', properties: {} },
          }],
        },
      }));
      return;
    }
    res.writeHead(202).end();
  });
  mcpServer.listen(0, '127.0.0.1');
  await once(mcpServer, 'listening');
  t.after(() => { mcpServer.closeAllConnections(); mcpServer.close(); });
  const mcpAddr = mcpServer.address();
  assert.ok(mcpAddr && typeof mcpAddr !== 'string');

  await writeFile(join(globalDir, 'models', 'default.json'), JSON.stringify({
    name: 'Default',
    defaultModel: 'fast',
    models: {
      fast: { model: 'mock-fast', baseUrl: 'http://127.0.0.1:9999/v1', stream: false },
    },
  }, null, 2), 'utf8');

  await writeFile(join(globalDir, 'mcp', 'slow-http.json'), JSON.stringify({
    url: `http://127.0.0.1:${mcpAddr.port}/mcp`,
    description: 'Slow MCP server',
  }, null, 2), 'utf8');

  const prevGlobalDir = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevGlobalDir === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevGlobalDir;
  });

  const startedAt = Date.now();
  let startupElapsedMs = 0;
  let initialConnected: boolean | undefined;
  let updatedResource: ResourceStatusSummary | undefined;

  const exitCode = await main(['--workspace', workspace], {
    isTTY: true,
    deferMcp: true,
    tui: async bridge => {
      startupElapsedMs = Date.now() - startedAt;
      const initial = bridge.getResourceStatus!();
      const slowInitial = initial.mcp.find(m => m.name === 'slow-http');
      assert.ok(slowInitial, 'deferred MCP entry should be visible as pending immediately');
      initialConnected = slowInitial.connected;

      await new Promise<void>((resolveReady, rejectReady) => {
        const timer = setTimeout(() => rejectReady(new Error('Timed out waiting for onResourcesChange')), 5000);
        const unsub = bridge.onResourcesChange!(resources => {
          const entry = resources.mcp.find(m => m.name === 'slow-http');
          if (entry?.connected) {
            clearTimeout(timer);
            updatedResource = resources;
            unsub();
            resolveReady();
          }
        });
      });
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(initialConnected, false, 'MCP must still be connecting when TUI starts');
  assert.ok(startupElapsedMs < 300, `expected fast startup (<300ms) while MCP delays 350ms, took ${startupElapsedMs}ms`);
  const finalMcp = updatedResource?.mcp.find(m => m.name === 'slow-http');
  assert.equal(finalMcp?.connected, true);
  assert.equal(finalMcp?.toolCount, 1);
});
