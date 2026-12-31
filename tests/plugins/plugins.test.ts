import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUILTIN_THEMES,
  LlmRunner,
  PluginRegistry,
  Runtime,
  assertSafePluginId,
  createOrgCapabilities,
  createPluginScaffold,
  createTuiPlugin,
  createWorkspaceCapabilities,
  loadPluginConfigPayload,
  loadPluginModule,
  main,
  redactPluginConfigSecrets,
  registerTheme,
  resolvePluginDirectoryEntry,
  resolveSkin,
  savePluginConfigLayer,
  setWorkspaceTrust,
  validatePluginConfigValues,
  type ClawConfig,
  type ClawPlugin,
  type ModelAdapter,
  type PluginConfigSchema,
} from '../../src/index.js';
import { openBackend } from '../../src/backend/index.js';
import { BridgeSource } from '../../src/tui/source/bridge-source.js';
import { Store, stripAnsi } from '../../src/tui/index.js';
import { runInlineApp } from '../../src/tui/ui/inline.js';

const baseConfig: ClawConfig = {
  defaultModel: 'planner',
  models: {
    planner: { model: 'test-planner' },
    ext: { model: 'test-external' },
  },
};

test('loadPluginModule & PluginRegistry support all export shapes, directory manifests, overrides, LIFO dispose, and reset', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plug-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Named export `plugin` and `setup`
  const namedPluginFile = join(dir, 'named-plugin.mjs');
  await writeFile(namedPluginFile, `
    export const plugin = {
      name: 'named-p',
      setup(api) {
        api.addCommand({ name: '/hello', description: 'v1', execute: () => 'v1' });
      },
    };
  `, 'utf8');

  const namedSetupFile = join(dir, 'named-setup.mjs');
  await writeFile(namedSetupFile, `
    export function setup(api) {
      api.addCommand({ name: 'HELLO', description: 'v2 override', execute: () => 'v2' });
    }
  `, 'utf8');

  // 2. Subdirectory plugin with `package.json` `"clawminions": { "plugin": "./dist/entry.mjs" }`
  const subDir = join(dir, 'pkg-plugin');
  await mkdir(join(subDir, 'dist'), { recursive: true });
  await writeFile(join(subDir, 'package.json'), JSON.stringify({
    name: '@demo/modular-plugin',
    clawminions: { plugin: './dist/entry.mjs' },
  }), 'utf8');
  await writeFile(join(subDir, 'dist', 'entry.mjs'), `
    export default (api) => {
      api.addCapability({
        name: 'demo.ping',
        bundle: 'demo',
        readOnly: true,
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        execute: async () => ({ pong: true }),
      });
    };
  `, 'utf8');

  const resolvedMeta = await resolvePluginDirectoryEntry(subDir);
  assert.equal(resolvedMeta.name, '@demo/modular-plugin');
  assert.ok(resolvedMeta.entry?.endsWith('entry.mjs'));

  const registry = new PluginRegistry();
  await registry.apply(await loadPluginModule(namedPluginFile), baseConfig, dir);
  await registry.apply(await loadPluginModule(namedSetupFile), baseConfig, dir);
  await registry.apply(await loadPluginModule(subDir), baseConfig, dir);

  // Command override deduplicates case-insensitively and strips leading "/"
  assert.equal(registry.commands.length, 1);
  assert.equal(registry.commands[0]?.name, 'HELLO');
  assert.equal(registry.commands[0]?.description, 'v2 override');
  assert.equal(registry.capabilities.length, 1);
  assert.equal(registry.immediateCapabilityNames.has('demo.ping'), false);

  // LIFO cleanup order + error isolation in dispose() and reset()
  const order: string[] = [];
  await registry.apply(() => () => { order.push('first'); }, baseConfig, dir);
  await registry.apply(() => () => { order.push('throws'); throw new Error('cleanup boom'); }, baseConfig, dir);
  await registry.apply(() => async () => { order.push('last'); }, baseConfig, dir);

  await registry.reset();
  assert.deepEqual(order, ['last', 'throws', 'first'], 'cleanups must run in LIFO order and isolate errors');
  assert.equal(registry.commands.length, 0);
  assert.equal(registry.capabilities.length, 0);
});

test('failed UI registration restores overridden slots and reset clears the surviving owner', async () => {
  const registry = new PluginRegistry();
  const host = async () => {};
  const { commands, eventListeners } = registry;
  await registry.apply(api => {
    api.setTuiHost(host);
    api.addCommand({ name: 'status', description: 'Original', execute: () => {} });
    api.onEvent(() => {});
    api.addUiTheme({ id: 'accent', label: 'First', accent: '#abc' });
    api.contributeUi({ kind: 'theme', id: ' accent ', label: ' Updated ', accent: '#abcd' });
  }, baseConfig, process.cwd(), { id: 'base' });

  await assert.rejects(registry.apply(api => {
    api.setTuiHost(async () => {});
    api.addCommand({ name: '/STATUS', description: 'Override', execute: () => {} });
    api.onEvent(() => {});
    api.onConfigChange(() => {});
    api.setRunner(runner => runner);
    api.setModelFetch(fetch => fetch);
    api.contributeUi({ kind: 'theme', id: 'accent', label: 'Other', accent: '#12345678' });
    api.contributeUi({ kind: 'theme', id: 'invalid', label: 'Invalid', accent: 'red' });
  }, baseConfig, process.cwd(), { id: 'override' }), /valid hex color/);

  assert.equal(registry.tuiHost, host);
  assert.equal(commands[0]?.pluginId, 'base');
  assert.equal(eventListeners.size, 1);
  assert.deepEqual(registry.getDescriptor('override')?.hooks, []);
  assert.deepEqual(registry.listUiContributions(), [
    { pluginId: 'base', kind: 'theme', id: 'accent', label: 'Updated', accent: '#abcd' },
  ]);

  await registry.reset();
  assert.equal(registry.tuiHost, undefined);
  assert.equal(commands.length, 0);
  assert.equal(eventListeners.size, 0);
  assert.deepEqual(registry.listUiContributions(), []);
});

test('same-ID replacement awaits cleanup exactly once, even when the next setup fails', async () => {
  const registry = new PluginRegistry();
  const order: string[] = [];
  const apply = (version: number) => registry.apply(api => {
    order.push(`setup ${version}`);
    api.addCommand({ name: `v${version}`, description: 'version', execute: () => String(version) });
    if (version === 3) throw new Error('cannot start');
    return async () => {
      await new Promise<void>(resolve => setImmediate(resolve));
      order.push(`cleanup ${api.getConfig().version}`);
      if (version === 1) throw new Error('cannot stop');
    };
  }, baseConfig, '.', { id: 'replace', pluginConfig: { version } });

  await apply(1);
  await registry.apply(() => () => { order.push('other'); }, baseConfig, '.', { id: 'other' });
  await apply(2);
  assert.deepEqual(order, ['setup 1', 'cleanup 1', 'setup 2']);
  assert.deepEqual(registry.commands.map(c => c.name), ['v2']);
  assert.ok(registry.getDescriptor('replace')?.diagnostics.some(d => d.stage === 'dispose' && /cannot stop/.test(d.message)));

  await assert.rejects(apply(3), /cannot start/);
  assert.equal(registry.commands.length, 0);
  assert.equal(registry.getDescriptor('replace')?.status, 'error');
  await registry.dispose();
  assert.deepEqual(order, ['setup 1', 'cleanup 1', 'setup 2', 'cleanup 2', 'setup 3', 'other']);
});

test('a missing snapshot mode after reload rejects new sessions instead of falling back to git-shadow', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'claw-snapshot-reload-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const configPath = join(workspace, 'config.json');
  await writeFile(configPath, JSON.stringify(baseConfig));
  const options = { workspace, configPath, snapshot: 'memory-vault', deferPreflight: true };
  const missingMode = /--snapshot.*memory-vault/;
  await assert.rejects(openBackend(options), missingMode);

  let enabled = true;
  let creations = 0;
  const backend = await openBackend({ ...options, plugins: [api => {
    if (enabled) api.addSnapshotMode('memory-vault', () => {
      creations++;
      return { capture: async () => 'id', diff: async () => '', restore: async () => {} };
    });
  }] });
  try {
    assert.equal(creations, 0, 'startup validation must not instantiate the adapter');
    await backend.prepareInitialRun();
    assert.equal(creations, 1);
    enabled = false;
    await backend.bridge.reloadResources!();
    await assert.rejects(backend.prepareInitialRun(), missingMode);
    enabled = true;
    await backend.bridge.reloadResources!();
    await backend.prepareInitialRun();
    assert.equal(creations, 2);
  } finally {
    await backend.close();
  }
});

test('modular plugin composes setModelAdapter, addSnapshotMode, and directory --plugin end-to-end via CLI with cost - when unpriced', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plug-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ws = join(dir, 'ws');
  const plugDir = join(dir, 'all-in-one-plugin');
  await mkdir(ws, { recursive: true });
  await mkdir(plugDir, { recursive: true });

  await writeFile(join(plugDir, 'package.json'), JSON.stringify({
    name: 'custom-stack',
    clawminions: { plugin: './plugin.mjs' },
  }), 'utf8');

  await writeFile(join(plugDir, 'plugin.mjs'), `
    export default {
      name: 'custom-stack',
      setup(api) {
        const snapshots = new Map();
        api.addSnapshotMode('memory-vault', () => ({
          async capture(label) {
            const id = 'vault-' + (label || '1');
            snapshots.set(id, true);
            return id;
          },
          async diff(id) { return snapshots.has(id) ? 'M memo.txt' : ''; },
          async restore() {},
        }));

        api.addCapability({
          name: 'custom.stamp',
          description: 'Return modular stamp',
          readOnly: true,
          parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
          execute: async (args) => ({ stamped: 'MOD:' + String(args.tag) }),
        });

        api.setModelAdapter(() => ({
          async complete(req) {
            const toolMsgs = req.messages.filter(m => m.role === 'tool');
            if (toolMsgs.length === 0) {
              return {
                message: {
                  role: 'assistant',
                  content: null,
                  toolCalls: [
                    { id: 'c1', name: 'snapshot', arguments: JSON.stringify({ label: 'init' }) },
                    { id: 'c2', name: 'custom.stamp', arguments: JSON.stringify({ tag: req.model }) },
                  ],
                },
                usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cachedInputTokens: 60 },
              };
            }
            return {
              message: {
                role: 'assistant',
                content: null,
                toolCalls: [{
                  id: 'c3',
                  name: 'send',
                  arguments: JSON.stringify({ to: 'user', content: 'Delivered via ' + toolMsgs.map(m => m.content).join(' | ') }),
                }, {
                  id: 's3',
                  name: 'sleep',
                  arguments: '{}',
                }],
              },
              usage: { inputTokens: 140, outputTokens: 20, totalTokens: 160, cachedInputTokens: 100 },
            };
          },
        }));
      },
    };
  `, 'utf8');

  const cfgPath = join(dir, 'claw.json');
  await writeFile(cfgPath, JSON.stringify({
    defaultModel: 'architect',
    models: {
      architect: { model: 'virtual-model' }, // Intentionally no inputCostPerMillion / outputCostPerMillion
    },
  }), 'utf8');

  let cliOut = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    cliOut += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  }) as typeof process.stdout.write;

  try {
    const code = await main([
      '--config', cfgPath,
      '--workspace', ws,
      '--plugin', plugDir,
      '--snapshot', 'memory-vault',
      '--plain',
      'Run modular stack',
    ]);
    assert.equal(code, 0);
  } finally {
    process.stdout.write = origWrite;
  }

  assert.match(cliOut, /vault-init/);
  assert.match(cliOut, /MOD:architect/);
  assert.match(cliOut, /310 tokens \(cached 160 71%\/62%\) \| cost - \| 1 minion/);

  const latest = JSON.parse(await readFile(join(ws, '.clawminions', 'latest.json'), 'utf8')) as { directory: string };
  const summary = JSON.parse(await readFile(join(latest.directory, 'summary.json'), 'utf8'));
  assert.equal(summary.pricingConfigured, false);
  assert.equal(summary.estimatedCost, null);
  assert.equal(summary.savedCacheCost, null);
  assert.equal(summary.usage.cachedInputTokens, 160);
});

test('multiple plugins chain setRunner middlewares and isolate throwing onEvent / onState listeners', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plug-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const traceOrder: string[] = [];
  let observedGoal = '';
  let observedStatus = '';
  const settledBy: unknown[] = [];

  const outerAuditPlugin: ClawPlugin = {
    name: 'outer-audit',
    setup(api) {
      // Faulty listener first: Runtime & Host must isolate it so later listeners and execution continue
      api.onEvent(() => { throw new Error('broken plugin event listener'); });
      api.onEvent(ev => {
        if (ev.type === 'runtime.start') observedGoal = String(ev.data?.goal ?? '');
        if (ev.type === 'wait.settled') settledBy.push(ev.data?.settledBy);
      });
      api.onState(() => { throw new Error('broken plugin state listener'); });
      api.onState(st => { observedStatus = String(st.status ?? ''); });

      api.setRunner(next => ({
        async run(ctx) {
          traceOrder.push(`outer:before:${ctx.minion.name}`);
          const res = await next.run(ctx);
          traceOrder.push(`outer:after:${ctx.minion.name}`);
          return res;
        },
      }));
    },
  };

  // Second plugin routes minions with model === 'ext' to a deterministic external harness while delegating others to LlmRunner
  const externalHarnessPlugin: ClawPlugin = {
    name: 'external-router',
    setup(api) {
      api.setRunner(next => ({
        async run(ctx) {
          traceOrder.push(`router:${ctx.minion.model}`);
          if (ctx.minion.model === 'ext') {
            await ctx.invoke('sleep', {});
            return {
              text: 'external-specialist-done',
              usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
            };
          }
          return next.run(ctx);
        },
      }));
    },
  };

  const registry = new PluginRegistry();
  await registry.apply(outerAuditPlugin, baseConfig, dir);
  await registry.apply(externalHarnessPlugin, baseConfig, dir);

  let rootStep = 0;
  const fakeAdapter: ModelAdapter = {
    async complete() {
      rootStep++;
      if (rootStep === 1) {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [
              { id: 'sp1', name: 'hire', arguments: JSON.stringify({ members: [{ name: 'cli-worker', model: 'ext', instructions: 'run external', capabilities: [{ name: 'sleep', delegable: false }] }] }) },
              { id: 'wt1', name: 'wait', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'done', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'hybrid team complete' }) }, { id: 'sleep-done', name: 'sleep', arguments: '{}' }],
        },
        usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      };
    },
  };

  const caps = [...createWorkspaceCapabilities(), ...createOrgCapabilities()];
  const runner = registry.buildRunner(new LlmRunner(fakeAdapter, { maxSteps: 4 }), fakeAdapter, baseConfig);
  const runtime = new Runtime({
    workspace: dir,
    capabilities: caps,
    runner,
    validModels: ['planner', 'ext'],
    // Arm the root's wait before the external runner gets its first wake.
    limits: { maxConcurrent: 1 },
    telemetry: { emit: ev => registry.emitEvent(ev) },
    persistState: st => registry.emitState(st),
  });

  await runtime.start({
    name: 'initial',
    model: 'planner',
    instructions: 'Coordinate hybrid team.',
    capabilities: caps.map(c => ({ name: c.name, delegable: true })),
    initialMessage: 'Test hybrid runner chain',
  });
  const result = await runtime.run();
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'hybrid team complete');
  const worker = runtime.get('cli-worker');
  assert.deepEqual(settledBy, [[worker.id]]);
  assert.equal(worker.history.at(-1)?.content, 'external-specialist-done');
  assert.doesNotMatch(JSON.stringify(runtime.get('initial').history), /external-specialist-done/);
  assert.equal(observedGoal, 'Test hybrid runner chain');
  assert.equal(observedStatus, 'completed');
  assert.ok(traceOrder.includes('router:planner'));
  assert.ok(traceOrder.includes('router:ext'));
});

test('createTuiPlugin and custom setTuiHost drive CliRuntimeBridge slash commands and standby goals', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plug-tui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  registerTheme({ ...BUILTIN_THEMES.orange, name: 'modular-cyan', brand: '#06b6d4' });
  const skinPlugin = createTuiPlugin({ theme: 'modular-cyan' });
  const skinReg = new PluginRegistry();
  await skinReg.apply(skinPlugin, baseConfig, dir);
  assert.equal(typeof skinReg.tuiHost, 'function');
  assert.equal(resolveSkin({ theme: 'modular-cyan' }).theme.brand, '#06b6d4');

  const cfgPath = join(dir, 'claw.json');
  await writeFile(cfgPath, JSON.stringify({
    defaultModel: 'm',
    models: { m: { model: 'stub' } },
  }), 'utf8');

  const eventsSeen: string[] = [];
  let cmdOutput = '';
  const customHostPlugin: ClawPlugin = api => {
    api.setModelAdapter(() => ({
      async complete() {
        return {
          message: {
            role: 'assistant',
            content: null,
            toolCalls: [{ id: 'fin', name: 'send', arguments: JSON.stringify({ to: 'user', content: 'from-custom-tui-host' }) }, { id: 'sleep-fin', name: 'sleep', arguments: '{}' }],
          },
          usage: { inputTokens: 8, outputTokens: 4, totalTokens: 12 },
        };
      },
    }));
    api.addCommand({
      name: 'boost',
      aliases: ['b'],
      description: 'Boost token budget',
      execute(args, ctx) {
        const n = Number(args) || 600_000;
        ctx.setLimits({ limits: { maxTokens: n } });
        ctx.notify(`boosted:${n}`);
        return `MAX=${ctx.getLimits().limits?.maxTokens}`;
      },
    });
    api.setTuiHost(async bridge => {
      const notes: string[] = [];
      cmdOutput = String(await bridge.runPluginCommand?.('b', '888000', m => notes.push(m)) ?? '');
      assert.deepEqual(notes, ['boosted:888000']);
      await new Promise<void>(resolveDone => {
        bridge.onEvent(ev => {
          eventsSeen.push(ev.type);
          if (ev.type === 'runtime.complete') resolveDone();
        });
        void bridge.startGoal?.('Execute from custom TUI plugin');
      });
    });
  };

  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    const code = await main(['--config', cfgPath, '--workspace', dir], {
      isTTY: true,
      plugins: [customHostPlugin],
    });
    assert.equal(code, 0);
  } finally {
    process.stdout.write = origWrite;
  }

  assert.equal(cmdOutput, 'MAX=888000');
  assert.ok(eventsSeen.includes('runtime.complete'));
});

test('interactive /plugins toggle and /reload hot-reload edited plugin files and dispose previous cleanups', { timeout: 25000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-plug-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const ws = join(root, 'ws');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'plugins'), { recursive: true });
  await mkdir(ws, { recursive: true });

  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  await writeFile(join(globalDir, 'models', 'default.json'), JSON.stringify({
    name: 'Local Default',
    defaultModel: 'worker',
    models: {
      worker: { model: 'local-v1', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false },
    },
  }), 'utf8');

  const cleanupLog = join(root, 'cleanups.log');
  const pluginFile = join(globalDir, 'plugins', 'live-cmd.mjs');
  const writePluginVersion = async (ver: string) => {
    await writeFile(pluginFile, `
      import { appendFileSync } from 'node:fs';
      export default (api) => {
        api.addCommand({
          name: 'ver',
          description: 'Show live plugin version',
          execute: () => 'LIVE_PLUGIN_${ver}',
        });
        return () => {
          appendFileSync(${JSON.stringify(cleanupLog)}, 'disposed:${ver}\\n', 'utf8');
        };
      };
    `, 'utf8');
  };
  await writePluginVersion('V1');

  const prevDir = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevDir === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevDir;
  });

  class FakeOut extends Writable {
    columns = 110;
    rows = 28;
    isTTY = true;
    data = '';
    override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
      this.data += chunk.toString();
      cb();
    }
  }
  const fakeOut = new FakeOut();
  const fakeIn = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return fakeIn; } });
  const io = { stdin: fakeIn as unknown as NodeJS.ReadStream, stdout: fakeOut as unknown as NodeJS.WriteStream };

  const sendLine = async (line: string) => {
    fakeIn.write(`${line}\r`);
    await new Promise(r => setTimeout(r, 80));
  };

  const exitCode = await main(['--workspace', ws], {
    isTTY: true,
    tui: async bridge => {
      const source = new BridgeSource(bridge);
      const store = new Store(source.prices, 0);
      const skin = resolveSkin({ language: 'en' }, { WT_SESSION: '1', NO_COLOR: '1' });
      const appPromise = runInlineApp({ store, source, initialSkin: skin, persist: false, io });

      await new Promise(r => setTimeout(r, 60));
      // 1. V1 command works initially
      await sendLine('/ver');
      // 2. Edit plugin on disk to V2 and run /reload -> disposes V1 and loads V2!
      await writePluginVersion('V2');
      await sendLine('/reload');
      await new Promise(r => setTimeout(r, 80));
      await sendLine('/ver');
      // 3. Disable plugin via /plugins live-cmd -> disposes V2 and unregisters /ver!
      await sendLine('/plugins live-cmd');
      await new Promise(r => setTimeout(r, 80));
      await sendLine('/ver');
      await sendLine('/exit');
      await appPromise;
    },
  });

  assert.equal(exitCode, 0);
  const plain = stripAnsi(fakeOut.data);
  assert.match(plain, /LIVE_PLUGIN_V1/);
  assert.match(plain, /LIVE_PLUGIN_V2/);
  assert.match(plain, /plugins "live-cmd": disabled/);
  assert.match(plain, /Unknown command: \/ver/);

  const cleanups = (await readFile(cleanupLog, 'utf8')).trim().split('\n');
  assert.deepEqual(cleanups, ['disposed:V1', 'disposed:V2']);
});

test('PluginRegistry transactional rollback, ownership tracking, UI contributions, and isolated event/state/modelSwitch dispatch', async () => {
  const registry = new PluginRegistry();

  // 1. Healthy plugin registers capability, command, snapshot mode, hooks, UI contributions, and diagnostics
  const receivedEvents: string[] = [];
  const receivedStates: string[] = [];
  const switchedProfiles: string[] = [];
  const configUpdates: Array<{ next: Record<string, unknown>; prev: Record<string, unknown> }> = [];

  const schema: PluginConfigSchema = {
    title: 'Telemetry Plus',
    fields: [
      { key: 'prefix', type: 'string', label: 'Prefix', default: '[tp]' },
      { key: 'apiToken', type: 'string', label: 'API Token', secret: true },
    ],
  };

  await registry.apply(
    {
      id: 'telemetry-plus',
      name: 'Telemetry Plus',
      version: '1.2.3',
      description: 'Adds metrics card and tools',
      author: 'Claw Team',
      tags: ['metrics', 'ui'],
      configSchema: schema,
      setup(api) {
        assert.equal(api.pluginId, 'telemetry-plus');
        assert.equal(api.getConfig().prefix, '[tp]');
        api.addCapability(
          {
            name: 'tp.ping',
            bundle: 'tp',
            readOnly: true,
            description: 'Ping metrics',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({ ok: true }),
          },
          { immediate: true },
        );
        api.addCommand({
          name: '/tp-status',
          aliases: ['tps'],
          description: 'Show status',
          group: 'metrics',
          execute: (_args, ctx) => `prefix=${String(ctx.getPluginConfig?.().prefix ?? '')}`,
        });
        api.addSnapshotMode('tp-snap', () => ({
          capture: async () => 's1',
          diff: async () => '',
          restore: async () => {},
        }));
        api.addUiCard({
          id: 'metrics-card',
          slot: 'plugin-detail',
          title: 'Live Metrics',
          badge: 'OK',
          tone: 'success',
          items: [{ label: 'Status', value: 'Ready' }],
        });
        api.addUiAction({
          id: 'run-status',
          slot: 'plugin-detail',
          label: 'Run Status',
          command: '/tp-status',
          defaultArgs: '--short',
        });
        api.addUiTheme({
          id: 'ocean-accent',
          label: 'Ocean Accent',
          accent: '#0ea5e9',
        });
        api.onEvent(ev => { receivedEvents.push(ev.type); });
        api.onState(st => { receivedStates.push(String(st.status ?? '')); });
        api.onModelSwitch(ctx => { switchedProfiles.push(ctx.profile.id); });
        api.onConfigChange((next, prev) => {
          configUpdates.push({ next: { ...next }, prev: { ...prev } });
          api.addUiCard({
            id: 'metrics-card',
            slot: 'plugin-detail',
            title: `Prefix: ${String(next.prefix ?? '')}`,
            tone: 'success',
          });
        });
        api.log('info', 'ready');
      },
    },
    baseConfig,
    process.cwd(),
    { source: 'project', entryPath: '/fake/telemetry-plus/index.mjs' },
  );

  // 2. Broken plugin registers partial capability/command/listener then throws -> must roll back completely!
  await assert.rejects(
    registry.apply(
      {
        id: 'broken-plugin',
        name: 'Broken Plugin',
        setup(api) {
          api.addCapability({
            name: 'broken.leak',
            description: 'Should be rolled back',
            parameters: { type: 'object', properties: {} },
            execute: async () => ({}),
          });
          api.addCommand({ name: 'broken-cmd', description: 'Should vanish', execute: () => 'bad' });
          api.addUiCard({ id: 'broken-card', slot: 'plugin-detail', title: 'Should vanish' });
          api.onEvent(() => { receivedEvents.push('SHOULD_NOT_RUN'); });
          throw new Error('setup exploded mid-way');
        },
      },
      baseConfig,
      process.cwd(),
      { source: 'global', entryPath: '/fake/broken/index.mjs' },
    ),
    /setup exploded mid-way/,
  );

  // 3. Throwing listener plugin must not block healthy plugin listeners
  await registry.apply(
    {
      id: 'noisy-listener',
      name: 'Noisy Listener',
      setup(api) {
        api.onEvent(() => { throw new Error('event boom'); });
        api.onState(() => { throw new Error('state boom'); });
        api.onModelSwitch(() => { throw new Error('switch boom'); });
      },
    },
    baseConfig,
    process.cwd(),
  );

  // Verify broken plugin rolled back all slots while healthy plugin remains intact
  assert.deepEqual(registry.capabilities.map(c => c.name), ['tp.ping']);
  assert.equal(registry.immediateCapabilityNames.has('tp.ping'), true);
  assert.deepEqual(registry.commands.map(c => c.name), ['tp-status']);
  assert.equal(registry.commands[0]?.pluginId, 'telemetry-plus');
  assert.equal(registry.listUiContributions().length, 3);

  const tpDesc = registry.getDescriptor('telemetry-plus');
  assert.ok(tpDesc);
  assert.equal(tpDesc.status, 'active');
  assert.equal(tpDesc.version, '1.2.3');
  assert.equal(tpDesc.author, 'Claw Team');
  assert.deepEqual(tpDesc.tags, ['metrics', 'ui']);
  assert.deepEqual(tpDesc.tools, ['tp.ping']);
  assert.equal(tpDesc.capabilities[0]?.immediate, true);
  assert.deepEqual(tpDesc.snapshotModes, ['tp-snap']);
  assert.ok(tpDesc.hooks.includes('event') && tpDesc.hooks.includes('state') && tpDesc.hooks.includes('modelSwitch') && tpDesc.hooks.includes('configChange'));
  assert.equal(tpDesc.hasConfigSchema, true);
  assert.equal(tpDesc.uiContributions.find(u => u.kind === 'action')?.command, 'tp-status');
  assert.ok(tpDesc.diagnostics.some(d => d.level === 'info' && d.message === 'ready'));

  const brokenDesc = registry.getDescriptor('broken-plugin');
  assert.ok(brokenDesc);
  assert.equal(brokenDesc.status, 'error');
  assert.equal(brokenDesc.loaded, false);
  assert.match(brokenDesc.error ?? '', /setup exploded mid-way/);
  assert.equal(brokenDesc.tools.length, 0);
  assert.equal(brokenDesc.commands.length, 0);
  assert.equal(brokenDesc.uiContributions.length, 0);

  // Verify isolated dispatch for event, state, and modelSwitch
  registry.emitEvent({ type: 'runtime.start', timestamp: new Date().toISOString(), data: {} });
  registry.emitState({ status: 'running' });
  await registry.notifyModelSwitch({
    profile: { id: 'fast', name: 'Fast', source: 'global', filePath: '/p.json', defaultModel: 'planner', models: baseConfig.models },
    workspace: process.cwd(),
    getLimits: () => ({}),
    setLimits: () => {},
    loadLimitsFile: async () => ({}),
  });

  assert.deepEqual(receivedEvents, ['runtime.start']);
  assert.deepEqual(receivedStates, ['running']);
  assert.deepEqual(switchedProfiles, ['fast']);
  const noisyDesc = registry.getDescriptor('noisy-listener');
  assert.equal(noisyDesc?.diagnostics.filter(d => d.level === 'error').length, 3);

  // Verify live config update notifies onConfigChange and refreshes UI contribution
  const handledLive = await registry.updatePluginConfig('telemetry-plus', { prefix: '[custom]', apiToken: 'sec-123' }, { hasProjectConfig: true });
  assert.equal(handledLive, true);
  assert.equal(configUpdates.length, 1);
  assert.equal(configUpdates[0]?.prev.prefix, '[tp]');
  assert.equal(configUpdates[0]?.next.prefix, '[custom]');
  assert.equal(registry.getDescriptor('telemetry-plus')?.hasProjectConfig, true);
  const updatedCard = registry.listUiContributions('telemetry-plus').find(c => c.kind === 'card');
  assert.equal(updatedCard?.kind === 'card' ? updatedCard.title : '', 'Prefix: [custom]');
});

test('plugin config validation, secret redaction, dual-layer persistence, and scaffold security', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-plug-cfg-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'global');
  const projectDir = join(root, 'project');

  const schema: PluginConfigSchema = {
    fields: [
      { key: 'mode', type: 'select', label: 'Mode', default: 'safe', options: [{ label: 'Safe', value: 'safe' }, { label: 'Fast', value: 'fast' }] },
      { key: 'concurrency', type: 'number', label: 'Concurrency', default: 2, min: 1, max: 16 },
      { key: 'enabled', type: 'boolean', label: 'Enabled', default: true },
      { key: 'tags', type: 'multiselect', label: 'Tags', default: ['a'], options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }] },
      { key: 'paths', type: 'string[]', label: 'Paths', default: [] },
      { key: 'apiKey', type: 'string', label: 'API Key', secret: true, required: true },
    ],
  };

  // Strict schema validation checks
  assert.throws(() => validatePluginConfigValues(schema, { mode: 'invalid' }, { partial: true }), /must be one of/);
  assert.throws(() => validatePluginConfigValues(schema, { concurrency: 99 }, { partial: true }), /must be <= 16/);
  assert.throws(() => validatePluginConfigValues(schema, { unknownField: 1 }, { partial: true }), /Unknown plugin config field/);
  assert.throws(() => validatePluginConfigValues(schema, { mode: 'fast' }, { partial: false }), /"apiKey" is required/);

  // Dual-layer save: global then project override, plus secret redaction
  await savePluginConfigLayer({
    pluginId: 'my-kit',
    scope: 'global',
    values: { mode: 'fast', concurrency: 4, apiKey: 'sk-global' },
    schema,
    globalDir,
    projectDir,
  });
  await savePluginConfigLayer({
    pluginId: 'my-kit',
    scope: 'project',
    values: { concurrency: 8 },
    schema,
    globalDir,
    projectDir,
  });

  const loaded = await loadPluginConfigPayload({ pluginId: 'my-kit', schema, globalDir, projectDir });
  assert.equal(loaded.hasGlobalConfig, true);
  assert.equal(loaded.hasProjectConfig, true);
  assert.equal(loaded.payload.effective.mode, 'fast');
  assert.equal(loaded.payload.effective.concurrency, 8);
  assert.equal(loaded.payload.effective.enabled, true);
  assert.equal(loaded.payload.effective.apiKey, 'sk-global');

  const redacted = redactPluginConfigSecrets(schema, loaded.payload.effective);
  assert.equal(redacted.apiKey, '••••••••');
  assert.equal(redacted.mode, 'fast');

  // Reset project layer restores global effective value
  const afterReset = await savePluginConfigLayer({
    pluginId: 'my-kit',
    scope: 'project',
    values: {},
    schema,
    globalDir,
    projectDir,
    reset: true,
  });
  assert.equal(afterReset.hasProjectConfig, false);
  assert.equal(afterReset.payload.effective.concurrency, 4);

  // Scaffold security: reject path traversal / invalid IDs
  assert.throws(() => assertSafePluginId('../evil'), /Invalid plugin id/);
  assert.throws(() => assertSafePluginId('BadCaps'), /Invalid plugin id/);
  await assert.rejects(
    createPluginScaffold({ id: '../escape', scope: 'project' }, { globalDir, projectDir }),
    /Invalid plugin id/,
  );

  // Create personalize scaffold and verify directory metadata + loadPluginModule merge
  const scaffolded = await createPluginScaffold(
    { id: 'brand-kit', name: 'Brand Kit', scope: 'project', template: 'personalize' },
    { globalDir, projectDir },
  );
  const resolved = await resolvePluginDirectoryEntry(scaffolded.directory);
  assert.equal(resolved.name, 'Brand Kit');
  assert.equal(resolved.version, '0.1.0');
  assert.ok(resolved.configSchema && resolved.configSchema.fields.length >= 3);

  const loadedMod = await loadPluginModule(scaffolded.directory);
  const reg = new PluginRegistry();
  await reg.apply(loadedMod, baseConfig, root, { id: 'brand-kit', source: 'project', entryPath: scaffolded.entryPath });
  const desc = reg.getDescriptor('brand-kit');
  assert.ok(desc);
  assert.equal(desc.hasConfigSchema, true);
  assert.ok(desc.uiContributions.some(c => c.kind === 'card'));
  assert.ok(desc.uiContributions.some(c => c.kind === 'theme'));
  assert.ok(desc.commands.some(c => c.name === 'brand-kit-info'));
});

test('bridge plugin lifecycle: onState wiring, config update + live hook, scaffold creation, and dual-layer project disabled toggle fix', { timeout: 25000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-plug-bridge-v2-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const ws = join(root, 'ws');
  const projectClaw = join(ws, '.clawminions');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'plugins', 'state-watcher'), { recursive: true });
  await mkdir(projectClaw, { recursive: true });

  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{
            id: 'call_done_1',
            type: 'function',
            function: { name: 'send', arguments: JSON.stringify({ to: ['user'], content: 'done' }) },
          }, {
            id: 'call_sleep_1',
            type: 'function',
            function: { name: 'sleep', arguments: '{}' },
          }],
        },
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
    models: { worker: { model: 'local-v1', baseUrl: `http://127.0.0.1:${addr.port}/v1`, stream: false } },
  }), 'utf8');

  // Disable state-watcher at PROJECT level initially to verify toggleResource(true) clears project disable!
  await writeFile(join(projectClaw, 'settings.json'), JSON.stringify({
    disabledPlugins: ['state-watcher'],
  }), 'utf8');

  const stateLog = join(root, 'states.log');
  await writeFile(join(globalDir, 'plugins', 'state-watcher', 'package.json'), JSON.stringify({
    name: 'State Watcher',
    version: '2.0.0',
    description: 'Tracks state snapshots and customizes label',
    clawminions: {
      plugin: './index.mjs',
      configSchema: {
        fields: [
          { key: 'tag', type: 'string', label: 'Tag', default: 'INIT' },
        ],
      },
    },
  }), 'utf8');
  await writeFile(join(globalDir, 'plugins', 'state-watcher', 'index.mjs'), `
    import { appendFileSync } from 'node:fs';
    export default {
      name: 'State Watcher',
      setup(api) {
        api.onState((state) => {
          appendFileSync(${JSON.stringify(stateLog)}, String(state.status ?? 'unknown') + '\\n', 'utf8');
        });
        api.onConfigChange((next) => {
          api.addUiCard({
            id: 'tag-card',
            slot: 'plugin-detail',
            title: 'Tag: ' + String(next.tag ?? ''),
          });
        });
        api.addCommand({
          name: 'watch-tag',
          description: 'Show current tag',
          execute(_args, ctx) {
            return 'TAG=' + String(ctx.getPluginConfig?.().tag ?? '');
          },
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

  let tagBefore = '';
  let tagAfter = '';
  let scaffoldedId = '';
  let cardTitleAfter = '';
  // Project scaffolds now require explicit local approval; authorize only this temporary workspace.
  const approval = await setWorkspaceTrust(ws, true);
  t.after(() => rm(approval.trustFile, { force: true }));

  const exitCode = await main(['--workspace', ws], {
    isTTY: true,
    tui: async bridge => {
      // 1. Initially disabled via project settings.json
      const initialStatus = bridge.getResourceStatus?.();
      const sw0 = initialStatus?.plugins.find(p => p.id === 'state-watcher');
      assert.ok(sw0);
      assert.equal(sw0.enabled, false);
      assert.equal(sw0.status, 'disabled');

      // 2. Toggle ON -> clears project settings.json disabledPlugins and loads plugin
      const nowEnabled = await bridge.toggleResource?.('plugin', 'state-watcher', true);
      assert.equal(nowEnabled, true);
      const sw1 = bridge.getResourceStatus?.().plugins.find(p => p.id === 'state-watcher');
      assert.equal(sw1?.status, 'active');
      assert.equal(sw1?.version, '2.0.0');

      // 3. Read & update plugin config via bridge (fires live onConfigChange + updates command config)
      const cfg0 = await bridge.getPluginConfig?.('state-watcher');
      assert.equal(cfg0?.effective.tag, 'INIT');
      tagBefore = String(await bridge.runPluginCommand?.('watch-tag', '', () => {}) ?? '');

      const updated = await bridge.updatePluginConfig?.('state-watcher', 'project', { tag: 'CUSTOM_TAG' });
      assert.equal(updated?.config.effective.tag, 'CUSTOM_TAG');
      tagAfter = String(await bridge.runPluginCommand?.('watch-tag', '', () => {}) ?? '');
      const card = updated?.resources.plugins.find(p => p.id === 'state-watcher')?.uiContributions.find(u => u.kind === 'card');
      cardTitleAfter = card?.kind === 'card' ? card.title : '';

      // 4. Create a new plugin scaffold via bridge and verify auto-reload discovers it
      const created = await bridge.createPluginScaffold?.({
        id: 'hello-scaffold',
        scope: 'project',
        template: 'tool-command',
      });
      scaffoldedId = created?.created.id ?? '';
      assert.ok(created?.resources.plugins.some(p => p.id === 'hello-scaffold' && p.status === 'active'));

      // 5. Run a goal so telemetry persists state -> verifies plugin onState hook receives state snapshots!
      await new Promise<void>(resolveDone => {
        bridge.onEvent(ev => {
          if (ev.type === 'runtime.complete') resolveDone();
        });
        void bridge.startGoal?.('Quick state test');
      });
    },
  });

  assert.equal(exitCode, 0);
  assert.equal(tagBefore, 'TAG=INIT');
  assert.equal(tagAfter, 'TAG=CUSTOM_TAG');
  assert.equal(cardTitleAfter, 'Tag: CUSTOM_TAG');
  assert.equal(scaffoldedId, 'hello-scaffold');

  const statesSeen = (await readFile(stateLog, 'utf8')).trim().split('\n').filter(Boolean);
  assert.ok(statesSeen.length > 0, 'api.onState must receive persisted state snapshots during a run');
});
