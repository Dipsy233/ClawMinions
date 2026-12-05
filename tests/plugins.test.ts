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
  createOrgCapabilities,
  createTuiPlugin,
  createWorkspaceCapabilities,
  loadPluginModule,
  main,
  registerTheme,
  resolvePluginDirectoryEntry,
  resolveSkin,
  type ClawConfig,
  type ClawPlugin,
  type ModelAdapter,
} from '../src/index.js';
import { BridgeSource } from '../src/tui/source/bridge-source.js';
import { Store, stripAnsi } from '../src/tui/index.js';
import { runInlineApp } from '../src/tui/ui/inline.js';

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
                    { id: 'c1', name: 'org.snapshot', arguments: JSON.stringify({ label: 'init' }) },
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
                  name: 'org.complete',
                  arguments: JSON.stringify({ output: 'Delivered via ' + toolMsgs.map(m => m.content).join(' | ') }),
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

  const latest = JSON.parse(await readFile(join(ws, '.claw', 'latest.json'), 'utf8')) as { directory: string };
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

  const outerAuditPlugin: ClawPlugin = {
    name: 'outer-audit',
    setup(api) {
      // Faulty listener first: Runtime & Host must isolate it so later listeners and execution continue
      api.onEvent(() => { throw new Error('broken plugin event listener'); });
      api.onEvent(ev => {
        if (ev.type === 'runtime.start') observedGoal = String(ev.data?.goal ?? '');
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
            return {
              text: 'external-specialist-done',
              history: [
                ...ctx.history,
                ...ctx.messages.map(m => ({ role: 'user' as const, content: m.content })),
                { role: 'assistant', content: 'external-specialist-done' },
              ],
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
              {
                id: 'sp1',
                name: 'org.spawn',
                arguments: JSON.stringify({ name: 'cli-worker', model: 'ext', instructions: 'run external', capabilities: [] }),
              },
              { id: 'wt1', name: 'org.wait', arguments: '{}' },
            ],
          },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        };
      }
      return {
        message: {
          role: 'assistant',
          content: null,
          toolCalls: [{ id: 'done', name: 'org.complete', arguments: JSON.stringify({ output: 'hybrid team complete' }) }],
        },
        usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 },
      };
    },
  };

  const caps = [...createWorkspaceCapabilities(), ...createOrgCapabilities()];
  const runner = registry.buildRunner(new LlmRunner(fakeAdapter), fakeAdapter, baseConfig);
  const runtime = new Runtime({
    workspace: dir,
    capabilities: caps,
    runner,
    validModels: ['planner', 'ext'],
    telemetry: {
      emit: ev => {
        for (const fn of registry.eventListeners) {
          try { fn(ev); } catch { /* isolated */ }
        }
      },
    },
    persistState: st => {
      for (const fn of registry.stateListeners) {
        try { fn(st); } catch { /* isolated */ }
      }
    },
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
  assert.equal(observedGoal, 'Test hybrid runner chain');
  assert.equal(observedStatus, 'completed');
  assert.ok(traceOrder.includes('router:planner'));
  assert.ok(traceOrder.includes('router:ext'));
});

test('createTuiPlugin and custom setTuiHost drive CliRuntimeBridge slash commands and standby goals', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-plug-tui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  registerTheme({ ...BUILTIN_THEMES.reef, name: 'modular-cyan', brand: '#06b6d4' });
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
            toolCalls: [{ id: 'fin', name: 'org.complete', arguments: JSON.stringify({ output: 'from-custom-tui-host' }) }],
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
      const skin = resolveSkin({ language: 'en', style: 'plain' }, { WT_SESSION: '1', NO_COLOR: '1' });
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
