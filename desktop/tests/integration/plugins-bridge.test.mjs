import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { build } from '../helpers/bundle.mjs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createLanProjector } from '../../bridge/lan/lan-projector.mjs';

const require = createRequire(import.meta.url);

async function compileTsModule(entryPoint) {
  const compiled = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `export * from './${entryPoint}'; export {WorkspaceSessionContext} from './desktop/src/features/sessions/WorkspaceSessionContext';`,
    },
    bundle: true,
    write: false,
    format: 'cjs',
    jsx: 'automatic',
    platform: 'node',
    external: ['react', 'react-dom', 'react-dom/server', '@claw-view'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', compiled.outputFiles[0].text)(require, mod, mod.exports);
  return mod.exports;
}

const configDraftMod = await compileTsModule('desktop/src/features/extensions/configDraft.ts');
const extensionsModalMod = await compileTsModule('desktop/src/features/extensions/ExtensionsModal.tsx');

test('configDraft pure helpers round-trip all 7 field types, validate constraints, and reject bad plugin IDs', () => {
  const schema = {
    title: 'Personalize Kit',
    fields: [
      { key: 'title', type: 'string', label: '标题', required: true, default: 'Default' },
      { key: 'token', type: 'string', label: '密钥', secret: true },
      { key: 'concurrency', type: 'number', label: '并发', min: 1, max: 16, default: 4 },
      { key: 'enabled', type: 'boolean', label: '自动应用', default: true },
      {
        key: 'mode',
        type: 'select',
        label: '模式',
        required: true,
        options: [
          { label: '快速', value: 'fast' },
          { label: '严格', value: 'strict' },
        ],
        default: 'fast',
      },
      {
        key: 'channels',
        type: 'multiselect',
        label: '通知通道',
        options: [
          { label: 'Toast', value: 'toast' },
          { label: 'Log', value: 'log' },
        ],
        default: ['toast'],
      },
      { key: 'patterns', type: 'string[]', label: '过滤规则', default: ['*.ts', '*.tsx'] },
      { key: 'extra', type: 'json', label: '高级 JSON', default: { retry: 2 } },
    ],
  };

  const payload = {
    pluginId: 'personalize-kit',
    schema,
    defaults: { title: 'Default', concurrency: 4, enabled: true, mode: 'fast', channels: ['toast'], patterns: ['*.ts'], extra: { retry: 2 } },
    global: { title: 'Global Title', concurrency: 6 },
    project: { mode: 'strict', patterns: ['src/**', 'desktop/**'] },
    effective: { title: 'Global Title', concurrency: 6, enabled: true, mode: 'strict', channels: ['toast'], patterns: ['src/**', 'desktop/**'], extra: { retry: 2 } },
  };

  const projectDraft = configDraftMod.buildScopeDraft(payload, 'project');
  assert.equal(projectDraft.title, 'Global Title');
  assert.equal(projectDraft.concurrency, '6');
  assert.equal(projectDraft.mode, 'strict');
  assert.equal(projectDraft.patterns, 'src/**\ndesktop/**');
  assert.equal(configDraftMod.isScopeFieldOverridden(payload, 'project', 'mode'), true);
  assert.equal(configDraftMod.isScopeFieldOverridden(payload, 'project', 'title'), false);

  const valid = configDraftMod.validateAndSerializeDraft(schema, {
    ...projectDraft,
    token: 'sk-test-value',
    extra: '{"retry": 3, "verbose": true}',
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.values.concurrency, 6);
  assert.equal(valid.values.enabled, true);
  assert.deepEqual(valid.values.patterns, ['src/**', 'desktop/**']);
  assert.deepEqual(valid.values.extra, { retry: 3, verbose: true });

  const invalid = configDraftMod.validateAndSerializeDraft(schema, {
    ...projectDraft,
    title: '   ',
    concurrency: '99',
    extra: '{bad json',
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errors.length, 3);

  assert.equal(configDraftMod.validatePluginScaffoldId('my-kit_01'), null);
  assert.notEqual(configDraftMod.validatePluginScaffoldId('../escape'), null);
  assert.notEqual(configDraftMod.validatePluginScaffoldId('UpperCase'), null);

  const formatted = configDraftMod.formatJsonDraftValue('[{"url":"http://127.0.0.1:7890","weight":2}]');
  assert.equal(formatted.ok, true);
  assert.equal(formatted.empty, false);
  assert.match(formatted.text, /\n  \{/);

  const emptyFmt = configDraftMod.formatJsonDraftValue('   ');
  assert.equal(emptyFmt.ok, true);
  assert.equal(emptyFmt.empty, true);

  const badFmt = configDraftMod.formatJsonDraftValue('[{"url":]');
  assert.equal(badFmt.ok, false);
  assert.match(badFmt.error, /JSON 语法错误/);
});

test('ExtensionsModal SSR renders plugin metadata, capabilities, commands, diagnostics and declarative slots', () => {
  const resources = {
    plugins: [
      {
        id: 'ship-workflow',
        name: 'Ship Workflow',
        version: '1.2.0',
        description: '工作流个性化扩展',
        author: 'ClawMinions',
        source: 'project',
        enabled: true,
        loaded: true,
        status: 'active',
        entryPath: '/workspace/.clawminions/plugins/ship-workflow/index.mjs',
        tags: ['workflow', 'custom'],
        hasConfigSchema: true,
        configSchema: {
          title: '工作流设置',
          fields: [{ key: 'env', type: 'string', label: '目标环境', default: 'staging' }],
        },
        tools: ['workflow.deploy'],
        capabilities: [{ name: 'workflow.deploy', description: 'Deploy service', bundle: 'workflow', readOnly: false }],
        commands: [{ name: 'wf-check', description: '检查发布状态', argHint: '[env]', group: 'ops' }],
        snapshotModes: ['custom-snap'],
        hooks: ['configChange', 'modelSwitch', 'modelFetch'],
        uiContributions: [
          {
            id: 'header-pill',
            pluginId: 'ship-workflow',
            kind: 'card',
            slot: 'extensions-header',
            title: '环境状态',
            badge: 'staging',
            tone: 'success',
          },
          {
            id: 'quick-check',
            pluginId: 'ship-workflow',
            kind: 'action',
            slot: 'plugin-detail',
            label: '一键检查',
            command: 'wf-check',
            defaultArgs: 'staging',
          },
          {
            id: 'custom-theme',
            pluginId: 'ship-workflow',
            kind: 'theme',
            label: '海渊青',
            accent: '#3fd9e0',
          },
        ],
        diagnostics: [{ level: 'warn', stage: 'config', message: '未设置生产环境密钥' }],
      },
    ],
    mcp: [{ name: 'docs-mcp', connected: true, toolCount: 3, source: 'project', enabled: true }],
    skills: [{ name: 'code-review', description: '代码审查技能', source: 'global', enabled: true }],
    warnings: [],
  };

  const html = renderToStaticMarkup(
    React.createElement(extensionsModalMod.WorkspaceSessionContext.Provider, { value: { activeWorkspaceKey: 'fixture' } },
    React.createElement(extensionsModalMod.ExtensionsModal, {
      open: true,
      initialTab: 'plugins',
      resources,
      tauriAvailable: true,
      onClose: () => {},
      onResourcesChange: () => {},
      onToggleResource: async () => {},
      onReloadResources: async () => {},
      onRunPluginCommand: async () => {},
      onNotify: () => {},
    })),
  );

  assert.match(html, /Ship Workflow/);
  assert.match(html, /v1\.2\.0/);
  assert.match(html, /workflow\.deploy/);
  assert.match(html, /\/wf-check/);
  assert.match(html, /环境状态/);
  assert.match(html, /一键检查/);
  assert.match(html, /海渊青/);
  assert.match(html, /钩子 · 模型请求传输/);
  assert.match(html, /未设置生产环境密钥/);
  assert.match(html, /新建插件/);

  const headerSlots = extensionsModalMod.collectSlotContributions(resources, 'extensions-header');
  assert.equal(headerSlots.length, 1);
  assert.equal(headerSlots[0].id, 'header-pill');
});

test('extensions.css loads after app.css with higher-specificity modal sizing so ExtensionsModal is never squashed to 560px', async () => {
  const { readFile } = await import('node:fs/promises');
  const [mainTsx, appCss, extCss] = await Promise.all([
    readFile('desktop/src/main.tsx', 'utf8'),
    readFile('desktop/src/styles/app.css', 'utf8'),
    readFile('desktop/src/features/extensions/extensions.css', 'utf8'),
  ]);
  assert.doesNotMatch(appCss, /@import\s+['"][^'"]*extensions\.css['"]/, 'extensions.css must not be imported before .modal-card in app.css');
  const appIdx = mainTsx.indexOf('./styles/app.css');
  const extIdx = mainTsx.indexOf('./features/extensions/extensions.css');
  assert.ok(appIdx >= 0 && extIdx > appIdx, 'main.tsx must import extensions.css after app.css');
  assert.match(extCss, /\.modal-card\.ext-mgr-card\s*\{[^}]*width:\s*min\(1040px/s);
  assert.match(extCss, /\.modal-head\.ext-head\s*\{[^}]*height:\s*auto/s);
});

test('LAN projector redacts plugin secrets, paths, configSchema and uiContributions while keeping safe metadata', () => {
  const projector = createLanProjector({
    bridge: { workspace: '/secret/workspace', models: {} },
    claw: {},
    artifacts: { record: () => {}, recordFromState: () => {}, recordFromEvent: () => {} },
    getSessionId: () => '',
  });
  const projected = projector.projectLanResources({
    plugins: [
      {
        id: 'acme-kit',
        name: 'Acme Kit',
        version: '2.0.1',
        description: 'Connects with sk-1234567890abcdefghij via http://alice:supersecret@10.0.0.2:7890',
        error: 'Proxy failed: socks5://bob:topsecret@10.0.0.3:1080',
        source: 'project',
        enabled: true,
        loaded: true,
        status: 'active',
        entryPath: '/secret/workspace/.clawminions/plugins/acme-kit/index.mjs',
        tags: ['ops', 'internal'],
        tools: ['acme.ping'],
        commands: [{ name: 'acme-ping', description: 'Ping', pluginId: 'acme-kit' }],
        hooks: ['modelFetch'],
        hasConfigSchema: true,
        configSchema: { fields: [{ key: 'apiKey', type: 'string', label: 'Key', secret: true }, { key: 'proxies', type: 'json', label: 'Proxies', secret: true }] },
        uiContributions: [{ id: 'x', pluginId: 'acme-kit', kind: 'action', slot: 'plugin-detail', label: 'Run', command: 'acme-ping' }],
      },
    ],
    mcp: [],
    skills: [],
    warnings: [],
  });

  assert.equal(projected.plugins.length, 1);
  const pl = projected.plugins[0];
  assert.equal(pl.id, 'acme-kit');
  assert.equal(pl.version, '2.0.1');
  assert.equal(pl.status, 'active');
  assert.deepEqual(pl.tags, ['ops', 'internal']);
  assert.deepEqual(pl.tools, ['acme.ping']);
  assert.deepEqual(pl.commands, ['acme-ping']);
  assert.equal(pl.entryPath, undefined);
  assert.equal(pl.configSchema, undefined);
  assert.equal(pl.uiContributions, undefined);
  assert.doesNotMatch(JSON.stringify(projected), /sk-1234567890|\/secret\/workspace|supersecret|topsecret|alice:|bob:/);
  assert.match(pl.description, /http:\/\/\[redacted\]:\[redacted\]@10\.0\.0\.2:7890/);
  assert.match(pl.error, /socks5:\/\/\[redacted\]:\[redacted\]@10\.0\.0\.3:1080/);
});

test('LAN projector preserves runtime lifecycle fields consumed by the shared view reducer', () => {
  const projector = createLanProjector({
    bridge: { models: {} },
    claw: {},
    artifacts: { record: () => {}, recordFromState: () => {}, recordFromEvent: () => {} },
    getSessionId: () => '',
  });
  const project = (type, data, minionId = 'root') => projector.safeEvent({ type, runId: 'run-1', minionId, data }, 'run-1');

  assert.equal(project('runtime.complete', { output: '交付内容', reason: 'done' }).data.output, '交付内容');
  const prose = '普通回复'.repeat(1500);
  assert.deepEqual(project('model.message', { requestId: 'r1', content: prose, reasoning: 'hidden' }).data,
    { requestId: 'r1', content: prose });

  for (const name of ['hire', 'spawn', 'org.spawn_team']) {
    const args = { members: [{ instructions: 'private' }, { instructions: 'private' }] };
    assert.deepEqual(project('tool.start', { name, arguments: JSON.stringify(args) }).data, { name, argsPreview: '2 members' });
  }

  const spawned = project('minion.spawn', {
    name: 'worker',
    model: 'model-a',
    parentId: 'root',
    spawnedBy: 'root',
    capabilities: [{ name: 'workspace.read', delegable: true }],
    writablePaths: ['src/**'],
    contacts: ['root'],
    waitFor: ['reviewer'],
    waitMode: 'any',
    initialMessage: '开始处理',
    briefPreview: '处理源码',
    instructionsPreview: '完成后汇报',
    initialInstructions: '完成后汇报，完整初始指令不应被投影到 LAN',
  }, 'worker');
  assert.deepEqual(spawned.data, {
    name: 'worker',
    model: 'model-a',
    parentId: 'root',
    spawnedBy: 'root',
    capabilities: [{ name: 'workspace.read', delegable: true }],
    writablePaths: ['src/**'],
    contacts: ['root'],
    waitFor: ['reviewer'],
    waitMode: 'any',
    initialMessage: '开始处理',
    briefPreview: '处理源码',
    instructionsPreview: '完成后汇报',
  });

  const configured = project('minion.configure', {
    model: 'model-b',
    writablePaths: ['desktop/**'],
    waitFor: [],
    fields: ['model', 'writablePaths'],
  }, 'worker');
  assert.deepEqual(configured.data, {
    model: 'model-b',
    writablePaths: ['desktop/**'],
    waitFor: [],
    fields: ['model', 'writablePaths'],
  });

  assert.deepEqual(project('user.resume', { answer: '继续', recipients: ['root'], resumedPeers: ['worker'] }).data, {
    answer: '继续',
    recipients: ['root'],
    resumedPeers: ['worker'],
  });
  assert.deepEqual(project('user.notify', { message: '已完成检查' }).data, { message: '已完成检查' });
});

test('Desktop bridge routes getPluginConfig / updatePluginConfig / createPluginScaffold and blocks them over LAN', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-plugin-bridge-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const sdk = join(scratch, 'mock-sdk.mjs');
  await writeFile(
    sdk,
    `export async function openBackend(options) {
      let configState = {
        pluginId: 'demo-plugin',
        schema: { title: 'Demo Config', fields: [{ key: 'greeting', type: 'string', label: 'Greeting', default: 'hi' }] },
        defaults: { greeting: 'hi' },
        global: {},
        project: { greeting: 'hello' },
        effective: { greeting: 'hello' },
        globalFile: '/global/plugin-configs/demo-plugin.json',
        projectFile: '/project/plugin-configs/demo-plugin.json',
      };
      let plugins = [{
        id: 'demo-plugin',
        name: 'Demo Plugin',
        version: '0.1.0',
        source: 'project',
        enabled: true,
        loaded: true,
        status: 'active',
        entryPath: '/project/.clawminions/plugins/demo-plugin/index.mjs',
        hasConfigSchema: true,
        configSchema: configState.schema,
        tools: ['demo.echo'],
        capabilities: [{ name: 'demo.echo', description: 'Echo', readOnly: true }],
        commands: [{ name: 'demo-say', description: 'Say greeting', group: 'demo' }],
        snapshotModes: [],
        hooks: ['configChange'],
        uiContributions: [],
        diagnostics: [],
      }];
      let commands = [{ name: 'demo-say', description: 'Say greeting', group: 'demo', pluginId: 'demo-plugin' }];
      const status = () => ({ plugins, mcp: [], skills: [], warnings: [] });
      const bridge = {
        workspace: options.workspace,
        runDir: '',
        models: {},
        onEvent: () => () => {},
        onState: () => () => {},
        listRecentRuns: async () => [],
        listModelProfiles: () => [],
        getLimitsConfig: () => ({}),
        getResourceStatus: () => status(),
        listPluginCommands: () => commands,
        runPluginCommand: async (name, args, notify) => {
          notify?.('notified:' + name);
          return 'out:' + name + ':' + args;
        },
        toggleResource: async (kind, id, enabled) => {
          const target = plugins.find(p => p.id === id);
          if (target) target.enabled = enabled ?? !target.enabled;
          return target ? target.enabled : false;
        },
        reloadResources: async () => status(),
        getPluginConfig: async (pluginId) => {
          if (pluginId !== 'demo-plugin') throw new Error('Unknown plugin');
          return configState;
        },
        updatePluginConfig: async (pluginId, scope, values, opts) => {
          if (opts?.reset) {
            configState = { ...configState, [scope]: {}, effective: { ...configState.defaults } };
          } else {
            configState = {
              ...configState,
              [scope]: { ...values },
              effective: { ...configState.defaults, ...(scope === 'global' ? values : configState.global), ...(scope === 'project' ? values : configState.project) },
            };
          }
          return { config: configState, resources: status() };
        },
        createPluginScaffold: async (opts) => {
          const created = {
            id: opts.id,
            name: opts.name || opts.id,
            scope: opts.scope,
            directory: '/project/.clawminions/plugins/' + opts.id,
            entryPath: '/project/.clawminions/plugins/' + opts.id + '/index.mjs',
          };
          plugins = [...plugins, {
            id: created.id,
            name: created.name,
            version: '0.1.0',
            source: created.scope,
            enabled: true,
            loaded: true,
            status: 'active',
            entryPath: created.entryPath,
            hasConfigSchema: true,
            tools: [],
            capabilities: [],
            commands: [],
            snapshotModes: [],
            hooks: [],
            uiContributions: [],
            diagnostics: [],
          }];
          return { created, resources: status() };
        },
      };
      return { bridge, close: async () => {} };
    }`,
  );

  const child = spawn(
    process.execPath,
    [resolve('desktop/bridge/server.mjs'), '--workspace', scratch, '--cli-entry', sdk],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: scratch, USERPROFILE: scratch, CLAWMINIONS_DIR: join(scratch, '.clawminions') } },
  );
  t.after(() => child.kill());

  const lines = createInterface({ input: child.stdout });
  t.after(() => lines.close());
  const iterator = lines[Symbol.asyncIterator]();

  async function waitFor(predicate) {
    for (;;) {
      const { done, value } = await iterator.next();
      assert.equal(done, false);
      const frame = JSON.parse(value);
      if (predicate(frame)) return frame;
    }
  }

  const ready = await waitFor((f) => f.type === 'ready');
  assert.equal(ready.payload.pluginCommands[0].pluginId, 'demo-plugin');
  assert.equal(ready.payload.pluginCommands[0].group, 'demo');

  let seq = 0;
  async function rpc(method, params = {}) {
    const id = `p_${++seq}`;
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    const frame = await waitFor((f) => f.type === 'response' && f.id === id);
    assert.equal(frame.ok, true, JSON.stringify(frame));
    return frame.result;
  }

  // 1. getPluginConfig
  const cfg = await rpc('getPluginConfig', { pluginId: 'demo-plugin' });
  assert.equal(cfg.effective.greeting, 'hello');

  // 2. updatePluginConfig
  const updated = await rpc('updatePluginConfig', {
    pluginId: 'demo-plugin',
    scope: 'project',
    values: { greeting: 'ahoy' },
  });
  assert.equal(updated.config.effective.greeting, 'ahoy');

  // 3. runPluginCommand normalizes string + notify callback from real CliRuntimeBridge
  const cmdRes = await rpc('runPluginCommand', { name: 'demo-say', args: 'world' });
  assert.equal(cmdRes.output, 'out:demo-say:world');
  assert.deepEqual(cmdRes.notifications, ['notified:demo-say']);

  // 4. toggleResource normalizes boolean return from real CliRuntimeBridge
  const toggled = await rpc('toggleResource', { kind: 'plugin', id: 'demo-plugin', enabled: false });
  assert.equal(toggled.enabled, false);
  assert.equal(toggled.resources.plugins[0].enabled, false);

  // 5. createPluginScaffold
  const scaffold = await rpc('createPluginScaffold', {
    id: 'my-kit',
    name: 'My Kit',
    scope: 'project',
    template: 'personalize',
  });
  assert.equal(scaffold.created.id, 'my-kit');
  assert.equal(scaffold.resources.plugins.length, 2);

  // 6. Verify LAN rejects sensitive plugin RPCs with 403
  const lan = await rpc('startLan', { endpoints: [{ host: '127.0.0.1', port: 0 }] });
  const base = `http://127.0.0.1:${lan.port}`;
  const pairRes = await fetch(`${base}/v1/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: lan.pairing.code }),
  });
  const { token } = await pairRes.json();
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

  for (const blocked of ['getPluginConfig', 'updatePluginConfig', 'createPluginScaffold', 'runPluginCommand']) {
    const res = await fetch(`${base}/v1/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: `lan-${blocked}`, method: blocked, params: { pluginId: 'demo-plugin' } }),
    });
    assert.equal(res.status, 403, `${blocked} must be blocked over LAN`);
  }

  // Verify LAN getResourceStatus redacts entryPath & configSchema
  const lanRes = await (
    await fetch(`${base}/v1/rpc`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: 'lan-res', method: 'getResourceStatus', params: {} }),
    })
  ).json();
  assert.equal(lanRes.result.plugins.length, 2);
  assert.equal(lanRes.result.plugins[0].entryPath, undefined);
  await rpc('stopLan');
});

test('Real dist SDK end-to-end plugin scaffold, config update, command execution and toggle over desktop bridge', { timeout: 25000 }, async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'claw-plugin-e2e-'));
  const fakeHome = join(scratch, 'home');
  const projectWs = join(scratch, 'workspace');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(fakeHome, { recursive: true });
  await mkdir(projectWs, { recursive: true });
  t.after(() => rm(scratch, { recursive: true, force: true }));

  const realCliEntry = resolve('dist/index.js');
  const { setWorkspaceTrust } = await import(pathToFileURL(realCliEntry).href);
  const trustOptions = { trustDir: join(fakeHome, '.clawminions', 'workspace-trust') };
  await setWorkspaceTrust(projectWs, true, trustOptions);
  try {
    const child = spawn(
      process.execPath,
      [resolve('desktop/bridge/server.mjs'), '--workspace', projectWs, '--cli-entry', realCliEntry],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CLAWMINIONS_DIR: join(fakeHome, '.clawminions') },
      },
    );
    t.after(() => child.kill());

    const lines = createInterface({ input: child.stdout });
    t.after(() => lines.close());
    const iterator = lines[Symbol.asyncIterator]();

    async function waitFor(predicate) {
      for (;;) {
        const { done, value } = await iterator.next();
        assert.equal(done, false);
        const frame = JSON.parse(value);
        if (predicate(frame)) return frame;
      }
    }

    await waitFor((f) => f.type === 'ready');

    let seq = 0;
    async function rpc(method, params = {}) {
      const id = `e2e_${++seq}`;
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      const frame = await waitFor((f) => f.type === 'response' && f.id === id);
      assert.equal(frame.ok, true, JSON.stringify(frame));
      return frame.result;
    }

    // Scaffold a real personalize plugin into the explicitly approved project workspace.
    const scaffold = await rpc('createPluginScaffold', {
      id: 'e2e-custom',
      name: 'E2E Custom',
      description: 'End-to-end test plugin',
      scope: 'project',
      template: 'personalize',
    });
    assert.equal(scaffold.created.id, 'e2e-custom');
    const pl = scaffold.resources.plugins.find((p) => p.id === 'e2e-custom');
    assert.ok(pl, 'scaffolded plugin should appear in resources');
    assert.equal(pl.enabled, true);
    assert.equal(pl.loaded, true);
    assert.equal(pl.hasConfigSchema, true);
    assert.ok((pl.uiContributions?.length ?? 0) > 0, 'personalize template should register UI contributions');

    // Read config schema & update project config
    const cfg = await rpc('getPluginConfig', { pluginId: 'e2e-custom' });
    assert.equal(cfg.pluginId, 'e2e-custom');
    assert.ok(Array.isArray(cfg.schema?.fields) && cfg.schema.fields.length > 0);
    const firstStringField = cfg.schema.fields.find((f) => f.type === 'string');
    assert.ok(firstStringField);
    const updated = await rpc('updatePluginConfig', {
      pluginId: 'e2e-custom',
      scope: 'project',
      values: { [firstStringField.key]: 'custom-value' },
    });
    assert.equal(updated.config.project[firstStringField.key], 'custom-value');
    assert.equal(updated.config.effective[firstStringField.key], 'custom-value');

    // Execute plugin's command if present
    if (pl.commands && pl.commands.length > 0) {
      const cmdRes = await rpc('runPluginCommand', { name: pl.commands[0].name, args: '' });
      assert.equal(typeof cmdRes.output, 'string');
      assert.ok(Array.isArray(cmdRes.notifications));
    }

    // Toggle disable & re-enable
    const disabled = await rpc('toggleResource', { kind: 'plugin', id: 'e2e-custom', enabled: false });
    assert.equal(disabled.enabled, false);
    const reenabled = await rpc('toggleResource', { kind: 'plugin', id: 'e2e-custom', enabled: true });
    assert.equal(reenabled.enabled, true);
  } finally {
    await setWorkspaceTrust(projectWs, false, trustOptions);
  }
});
