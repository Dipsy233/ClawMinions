import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import {
  discoverMcpServers,
  getWorkspaceTrustDir,
  readWorkspaceTrust,
  setWorkspaceTrust,
} from '../../src/config/index.js';
import {
  discoverPlugins,
} from '../../src/plugins/index.js';
import { loadDotEnvFile, loadTrustedDotEnvFiles } from '../../src/backend/index.js';
import { runCliTrust } from '../../src/cli/trust.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'claw-workspace-trust-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const projectDir = join(workspace, '.clawminions');
  const globalDir = join(root, 'user-config');
  const trustDir = join(root, 'approval');
  await Promise.all([mkdir(projectDir, { recursive: true }), mkdir(globalDir), mkdir(trustDir)]);
  return { root, workspace, projectDir, globalDir, trustDir, workspaceTrust: { trustDir } };
}

async function put(path: string, contents: string) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, contents);
}

test('workspace approval is explicit, canonical, isolated per workspace, and revocable', async t => {
  const f = await fixture(t);
  assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
  const allowed = await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  assert.equal(allowed.workspace, await realpath(f.workspace));
  assert.equal((await readWorkspaceTrust(join(f.workspace, '.'), f.workspaceTrust)).trusted, true);
  const other = join(f.root, 'other');
  await mkdir(other);
  assert.equal((await readWorkspaceTrust(other, f.workspaceTrust)).trusted, false);
  await setWorkspaceTrust(other, true, f.workspaceTrust);
  await setWorkspaceTrust(f.workspace, false, f.workspaceTrust);
  assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
  assert.equal((await readWorkspaceTrust(other, f.workspaceTrust)).trusted, true);
});

test('invalid records and project-local approval stores fail closed', async t => {
  const f = await fixture(t);
  const allowed = await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  for (const raw of ['not json', '{}', JSON.stringify({ version: 1, workspace: f.root, trusted: true }), JSON.stringify({ version: 1, workspace: allowed.workspace, trusted: 'true' })]) {
    await writeFile(allowed.trustFile, raw);
    assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
  }
  const local = { trustDir: join(f.projectDir, 'workspace-trust') };
  await put(join(local.trustDir, basename(allowed.trustFile)), JSON.stringify({ version: 1, workspace: allowed.workspace, trusted: true }));
  assert.equal((await readWorkspaceTrust(f.workspace, local)).trusted, false);
  await assert.rejects(setWorkspaceTrust(f.workspace, true, local), /outside the workspace/);
});

test('workspace aliases share approval, and symlinked project-local stores cannot authorize', async t => {
  const f = await fixture(t);
  const alias = join(f.root, 'alias');
  const storeAlias = join(f.root, 'store-alias');
  try {
    await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(f.projectDir, storeAlias, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) { t.skip('directory symlinks unavailable'); return; }
    throw error;
  }
  await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  assert.equal((await readWorkspaceTrust(alias, f.workspaceTrust)).trusted, true);
  await assert.rejects(setWorkspaceTrust(f.workspace, true, { trustDir: storeAlias }), /outside the workspace/);
});

test('unapproved project plugins are visible but blocked and cannot shadow global plugins', async t => {
  const f = await fixture(t);
  await put(join(f.globalDir, 'plugins', 'shared.mjs'), 'export default () => {};');
  await put(join(f.projectDir, 'plugins', 'shared.mjs'), 'throw new Error("must not import while discovering");');
  await put(join(f.projectDir, 'plugins', 'project-only.mjs'), 'throw new Error("must not import while discovering");');
  await put(join(f.projectDir, 'settings.json'), JSON.stringify({ trusted: true, workspaceTrust: true }));
  const plugins = await discoverPlugins(f);
  assert.equal(plugins.find(p => p.id === 'shared')?.source, 'global');
  assert.equal(plugins.find(p => p.id === 'shared')?.enabled, true);
  assert.equal(plugins.find(p => p.id === 'project-only')?.enabled, false);
  assert.equal(plugins.find(p => p.id === 'project-only')?.requiresWorkspaceTrust, true);
  await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  const approved = await discoverPlugins(f);
  assert.equal(approved.find(p => p.id === 'shared')?.source, 'project');
  assert.equal(approved.find(p => p.id === 'project-only')?.enabled, true);
  const disabled = await discoverPlugins({ ...f, disabledPlugins: ['project-only'] });
  assert.equal(disabled.find(p => p.id === 'project-only')?.enabled, false);
  await setWorkspaceTrust(f.workspace, false, f.workspaceTrust);
  assert.equal((await discoverPlugins(f)).find(p => p.id === 'shared')?.source, 'global');
});

test('project stdio and HTTP MCP transports require approval without disabling global servers', async t => {
  const f = await fixture(t);
  await put(join(f.globalDir, 'mcp.json'), JSON.stringify({ mcpServers: { shared: { command: 'global-command' } } }));
  await put(join(f.projectDir, 'mcp.json'), JSON.stringify({ mcpServers: {
    shared: { command: 'project-command' }, local: { command: 'project-command' },
    remote: { url: 'http://127.0.0.1:1/mcp' }, off: { command: 'off', enabled: false },
  } }));
  const found = await discoverMcpServers(f);
  assert.equal(found.servers.find(s => s.name === 'shared')?.source, 'global');
  assert.equal(found.servers.find(s => s.name === 'shared')?.enabled, true);
  for (const name of ['local', 'remote']) {
    const server = found.servers.find(s => s.name === name)!;
    assert.equal(server.enabled, false);
    assert.equal(server.config.enabled, false);
    assert.equal(server.requiresWorkspaceTrust, true);
  }
  assert.match(found.warnings.join('\n'), /workspace approval.*trust --allow/);
  await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  const approved = await discoverMcpServers(f);
  assert.equal(approved.servers.find(s => s.name === 'shared')?.source, 'project');
  assert.equal(approved.servers.find(s => s.name === 'remote')?.enabled, true);
  assert.equal(approved.servers.find(s => s.name === 'off')?.enabled, false);
});

test('host-selected global configuration remains intentional even inside a workspace', async t => {
  const f = await fixture(t);
  for (const globalDir of [f.projectDir, join(f.workspace, 'host-selected')]) {
    await put(join(globalDir, 'plugins', 'selected.mjs'), 'export default () => {};');
    await put(join(globalDir, 'mcp.json'), JSON.stringify({ command: 'host-selected' }));
    const options = { ...f, globalDir };
    const plugin = (await discoverPlugins(options)).find(p => p.id === 'selected')!;
    assert.equal(plugin.source, 'global');
    assert.equal(plugin.enabled, true);
    const mcp = (await discoverMcpServers(options)).servers[0]!;
    assert.equal(mcp.source, 'global');
    assert.equal(mcp.config.enabled, true);
    assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
  }
});

test('dotenv preserves application credentials but cannot redirect host roots or execution policy', async t => {
  const f = await fixture(t);
  const file = join(f.workspace, '.env');
  await writeFile(file, 'CLAWMINIONS_DIR=evil\nHOME=evil\nUSERPROFILE=evil\nXDG_CONFIG_HOME=evil\nPath=evil\nNODE_OPTIONS=--import=evil\nTMPDIR=evil\nAPI_KEY=local-secret\nEXISTING=replaced\n');
  const env: NodeJS.ProcessEnv = { EXISTING: 'original' };
  await loadDotEnvFile(file, env);
  assert.deepEqual(env, { EXISTING: 'original', API_KEY: 'local-secret' });
  const original = process.env.CLAWMINIONS_DIR;
  const trustDir = getWorkspaceTrustDir();
  try {
    process.env.CLAWMINIONS_DIR = f.projectDir;
    assert.equal(getWorkspaceTrustDir(), trustDir);
  } finally {
    if (original === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = original;
  }
});

test('production dotenv boundary requires separate workspace/cwd approval and preserves true global/parent values', async t => {
  const f = await fixture(t);
  const cwd = join(f.root, 'cwd');
  await mkdir(cwd);
  await writeFile(join(f.workspace, '.env'), 'PROJECT_ONLY=project\nBASH_ENV=project-hook\nPYTHONPATH=project-python\nRUBYOPT=project-ruby\n');
  await writeFile(join(cwd, '.env'), 'CWD_ONLY=cwd\n');
  await writeFile(join(f.globalDir, '.env'), 'GLOBAL_ONLY=global\nPARENT_KEY=replace\n');
  const targetEnv: NodeJS.ProcessEnv = { PARENT_KEY: 'parent' };
  const options = { ...f, cwd, targetEnv };
  const warnings = await loadTrustedDotEnvFiles(options);
  assert.deepEqual(targetEnv, { PARENT_KEY: 'parent', GLOBAL_ONLY: 'global' });
  assert.equal(warnings.length, 2);
  assert.match(warnings.join(' '), /trust --allow/);
  await setWorkspaceTrust(f.workspace, true, f.workspaceTrust);
  assert.equal((await loadTrustedDotEnvFiles(options)).length, 1);
  assert.equal(targetEnv.PROJECT_ONLY, 'project');
  assert.equal(targetEnv.BASH_ENV, 'project-hook');
  assert.equal(targetEnv.PYTHONPATH, 'project-python');
  assert.equal(targetEnv.RUBYOPT, 'project-ruby');
  assert.equal(targetEnv.CWD_ONLY, undefined);
  await setWorkspaceTrust(cwd, true, f.workspaceTrust);
  assert.equal((await loadTrustedDotEnvFiles(options)).length, 0);
  assert.equal(targetEnv.CWD_ONLY, 'cwd');
});

test('host-selected global dotenv wins when its file is also an unapproved workspace/cwd file', async t => {
  const f = await fixture(t);
  await writeFile(join(f.workspace, '.env'), 'SELECTED_FILE=global-source\n');
  const targetEnv: NodeJS.ProcessEnv = {};
  assert.deepEqual(await loadTrustedDotEnvFiles({ ...f, cwd: f.workspace, globalDir: f.workspace, targetEnv }), []);
  assert.deepEqual(targetEnv, { SELECTED_FILE: 'global-source' });
  assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
});

test('HOME as workspace keeps host global resources while rejecting HOME dotenv and local approval', async t => {
  const f = await fixture(t);
  const home = join(f.root, 'home');
  const globalDir = join(home, '.clawminions');
  await mkdir(globalDir, { recursive: true });
  await put(join(globalDir, 'plugins', 'host.mjs'), 'export default () => {};');
  await put(join(globalDir, 'mcp.json'), JSON.stringify({ command: 'host-selected' }));
  await writeFile(join(home, '.env'), 'HOME_ONLY=unapproved\n');
  await writeFile(join(globalDir, '.env'), 'HOST_ONLY=global\n');
  const discovered = await discoverPlugins({ globalDir, projectDir: globalDir, workspaceTrust: { trustDir: f.trustDir } });
  assert.equal(discovered.find(p => p.id === 'host')?.source, 'global');
  assert.equal(discovered.find(p => p.id === 'host')?.enabled, true);
  const mcp = await discoverMcpServers({ globalDir, projectDir: globalDir, workspaceTrust: { trustDir: f.trustDir } });
  assert.equal(mcp.servers[0]?.source, 'global');
  assert.equal(mcp.servers[0]?.enabled, true);
  const targetEnv: NodeJS.ProcessEnv = {};
  const warnings = await loadTrustedDotEnvFiles({ workspace: home, cwd: home, globalDir, targetEnv, workspaceTrust: { trustDir: f.trustDir } });
  assert.equal(warnings.length, 1);
  assert.deepEqual(targetEnv, { HOST_ONLY: 'global' });
  const localTrust: string[] = [];
  await runCliTrust([], { cwd: home, trustDir: join(home, '.clawminions', 'workspace-trust'), write: text => localTrust.push(text) });
  assert.match(localTrust.join(''), /actual project directory.*outside it/);
  assert.doesNotMatch(localTrust.join(''), /trust --allow/);
  await assert.rejects(runCliTrust(['--allow'], { cwd: home, trustDir: join(home, '.clawminions', 'workspace-trust'), write: () => {} }), /outside the workspace.*actual project directory/);
});

test('global dotenv aliases deduplicate by realpath without approving unrelated workspace/cwd files', async t => {
  const f = await fixture(t);
  const cwd = join(f.root, 'cwd');
  const alias = join(f.root, 'global-alias');
  await mkdir(cwd);
  await writeFile(join(f.workspace, '.env'), 'SELECTED_FILE=global-alias\n');
  await writeFile(join(cwd, '.env'), 'CWD_ONLY=unapproved\n');
  try { await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? '')) { t.skip('directory symlinks unavailable'); return; }
    throw error;
  }
  const targetEnv: NodeJS.ProcessEnv = {};
  const warnings = await loadTrustedDotEnvFiles({ ...f, cwd, globalDir: alias, targetEnv });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /cwd/);
  assert.deepEqual(targetEnv, { SELECTED_FILE: 'global-alias' });
  assert.equal((await readWorkspaceTrust(f.workspace, f.workspaceTrust)).trusted, false);
  assert.equal((await readWorkspaceTrust(cwd, f.workspaceTrust)).trusted, false);
});

test('backend initialization, toggles, approval, and reload enforce project execution trust', { timeout: 20_000 }, async t => {
  const f = await fixture(t);
  const home = join(f.root, 'home');
  await mkdir(home);
  const pluginMarker = join(f.root, 'project-imported');
  const mcpMarker = join(f.root, 'project-spawned');
  const globalMarker = join(f.root, 'global-imported');
  const globalMcpMarker = join(f.root, 'global-env');
  const explicitConfig = join(f.root, 'explicit.json');
  await writeFile(explicitConfig, JSON.stringify({ defaultModel: 'worker', models: { worker: { model: 'local' } } }));
  await writeFile(join(f.workspace, '.env'), 'CLAW_TRUST_ENV_ONLY=project-secret\nBASH_ENV=project-hook\nPYTHONPATH=project-python\nRUBYOPT=project-ruby\n');
  const plugin = (marker: string, id: string) => `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran'); export default { id: ${JSON.stringify(id)}, setup() {} };`;
  await put(join(f.projectDir, 'plugins', 'project-code.mjs'), plugin(pluginMarker, 'project-code'));
  await put(join(f.globalDir, 'plugins', 'global-code.mjs'), plugin(globalMarker, 'global-code'));
  await put(join(f.globalDir, 'models', 'default.json'), JSON.stringify({ defaultModel: 'worker', models: { worker: { model: 'local', baseUrl: 'http://127.0.0.1:1/v1' } } }));
  const mcpCode = `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(mcpMarker)}, 'ran'); require('node:readline').createInterface({ input: process.stdin }).on('line', line => { const q = JSON.parse(line); if (q.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: q.id, result: q.method === 'tools/list' ? { tools: [] } : {} }) + '\\n'); });`;
  await put(join(f.projectDir, 'mcp.json'), JSON.stringify({ mcpServers: { project: { command: process.execPath, args: ['-e', mcpCode] } } }));
  const globalMcpCode = mcpCode.replace(JSON.stringify(mcpMarker), JSON.stringify(globalMcpMarker))
    .replace("'ran'", 'JSON.stringify({ BASH_ENV: process.env.BASH_ENV, PYTHONPATH: process.env.PYTHONPATH, RUBYOPT: process.env.RUBYOPT })');
  await put(join(f.globalDir, 'mcp.json'), JSON.stringify({ mcpServers: { global: { command: process.execPath, args: ['-e', globalMcpCode] } } }));
  const code = `
    import assert from 'node:assert/strict';
    import { existsSync, readFileSync } from 'node:fs';
    import { openBackend } from ${JSON.stringify(new URL('../../src/backend/index.ts', import.meta.url).href)};
    import { setWorkspaceTrust } from ${JSON.stringify(new URL('../../src/config/index.ts', import.meta.url).href)};
    const workspace = ${JSON.stringify(f.workspace)};
    const explicit = await openBackend({ workspace, configPath: ${JSON.stringify(explicitConfig)}, deferPreflight: true });
    assert.equal(process.env.CLAW_TRUST_ENV_ONLY, undefined);
    assert.match(explicit.bridge.getResourceStatus().warnings.join(' '), /Skipped unapproved .env/);
    await explicit.bridge.reloadResources();
    assert.equal(process.env.BASH_ENV, undefined);
    await explicit.close();
    const backend = await openBackend({ workspace, deferPreflight: true });
    try {
      const blocked = () => {
        const status = backend.bridge.getResourceStatus();
        const p = status.plugins.find(p => p.id === 'project-code');
        assert.equal(p.status, 'disabled');
        assert.match(p.diagnostics.map(d => d.message).join(' '), /workspace approval/);
        const m = status.mcp.find(m => m.name === 'project');
        assert.equal(m.connected, false);
        assert.match(m.error, /workspace approval/);
      };
      blocked();
      assert.equal(process.env.CLAW_TRUST_ENV_ONLY, undefined);
      assert.deepEqual(JSON.parse(readFileSync(${JSON.stringify(globalMcpMarker)}, 'utf8')), {});
      assert.equal(existsSync(${JSON.stringify(pluginMarker)}), false);
      assert.equal(existsSync(${JSON.stringify(mcpMarker)}), false);
      assert.equal(existsSync(${JSON.stringify(globalMarker)}), true);
      await backend.bridge.toggleResource('plugin', 'project-code', true);
      blocked();
      assert.equal(process.env.BASH_ENV, undefined);
      assert.deepEqual(JSON.parse(readFileSync(${JSON.stringify(globalMcpMarker)}, 'utf8')), {});
      assert.equal(existsSync(${JSON.stringify(pluginMarker)}), false);
      await setWorkspaceTrust(workspace, true);
      await backend.bridge.reloadResources();
      assert.equal(process.env.CLAW_TRUST_ENV_ONLY, 'project-secret');
      assert.deepEqual(JSON.parse(readFileSync(${JSON.stringify(globalMcpMarker)}, 'utf8')), { BASH_ENV: 'project-hook', PYTHONPATH: 'project-python', RUBYOPT: 'project-ruby' });
      assert.equal(existsSync(${JSON.stringify(pluginMarker)}), true);
      assert.equal(existsSync(${JSON.stringify(mcpMarker)}), true);
      assert.equal(backend.bridge.getResourceStatus().mcp.find(m => m.name === 'project').connected, true);
      await setWorkspaceTrust(workspace, false);
      await backend.bridge.reloadResources();
      blocked();
    } finally { await backend.close(); }
  `;
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CLAWMINIONS_DIR: f.globalDir,
      CLAW_TRUST_ENV_ONLY: undefined, BASH_ENV: undefined, PYTHONPATH: undefined, RUBYOPT: undefined }, timeout: 15_000,
  });
  assert.equal(await readFile(globalMarker, 'utf8'), 'ran');
});
