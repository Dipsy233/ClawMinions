import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { runCliTrust } from '../../src/cli/trust.js';
import { readWorkspaceTrust } from '../../src/config/index.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'claw-trust-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const options = { cwd: workspace, trustDir: join(root, 'approval'), write: (_text: string) => {} };
  return { root, workspace, options };
}

test('trust default and help are read-only and do not implicitly approve', async t => {
  const f = await fixture(t);
  const before = await readdir(f.root);
  let output = '';
  const options = { ...f.options, write: (text: string) => { output += text; } };
  assert.equal(await runCliTrust([], options), 0);
  assert.match(output, /not trusted/);
  assert.match(output, /trust --allow/);
  await runCliTrust(['--help'], options);
  assert.deepEqual(await readdir(f.root), before);
  assert.equal((await readWorkspaceTrust(f.workspace, options)).trusted, false);
});

test('trust requires an explicit allow flag, reports approval, and revoke restores blocked status', async t => {
  const f = await fixture(t);
  let output = '';
  const options = { ...f.options, write: (text: string) => { output += text; } };
  await runCliTrust(['--allow', '--workspace', f.workspace], options);
  assert.equal((await readWorkspaceTrust(f.workspace, options)).trusted, true);
  assert.match(output, /host permissions/);
  const file = (await readWorkspaceTrust(f.workspace, options)).trustFile;
  const record = await readFile(file, 'utf8');
  output = '';
  await runCliTrust([`--workspace=${f.workspace}`], options);
  assert.match(output, /Project extensions: trusted/);
  assert.equal(await readFile(file, 'utf8'), record);
  output = '';
  await runCliTrust(['--revoke'], options);
  assert.equal((await readWorkspaceTrust(f.workspace, options)).trusted, false);
  assert.match(output, /Close existing sessions\/restart/);
  output = '';
  await runCliTrust([], options);
  assert.match(output, /not trusted/);
});

test('invalid or conflicting trust arguments cannot accidentally write approval', async t => {
  const f = await fixture(t);
  for (const args of [['--allow', '--revoke'], ['--allow', '--unknown'], ['--allow', '--workspace'], ['--allow', '--workspace='], ['--allow', 'unexpected']]) {
    await assert.rejects(runCliTrust(args, f.options));
    assert.equal((await readWorkspaceTrust(f.workspace, f.options)).trusted, false);
  }
  assert.deepEqual(await readdir(f.root), ['workspace']);
});

test('main dispatches trust without loading project config, .env, plugins, or a model', { timeout: 25_000 }, async t => {
  const f = await fixture(t);
  const home = join(f.root, 'home');
  const projectDir = join(f.workspace, '.clawminions');
  await mkdir(join(projectDir, 'plugins'), { recursive: true });
  await mkdir(home);
  await writeFile(join(projectDir, 'plugins', 'bad.mjs'), 'throw new Error("project plugin executed in trust command");');
  await writeFile(join(f.workspace, '.env'), `CLAWMINIONS_DIR=${projectDir}\n`);
  const code = `import { main } from ${JSON.stringify(new URL('../../src/cli/index.ts', import.meta.url).href)}; process.exitCode = await main(JSON.parse(process.env.TRUST_TEST_ARGS));`;
  const run = (args: string[]) => promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
    env: { ...process.env, HOME: home, USERPROFILE: home, TRUST_TEST_ARGS: JSON.stringify(['trust', '--workspace', f.workspace, ...args]) }, timeout: 10_000,
  });
  assert.match((await run([])).stdout, /not trusted/);
  assert.deepEqual(await readdir(home), []);
  assert.match((await run(['--allow'])).stdout, /Project extensions: trusted/);
  assert.match((await run([])).stdout, /Project extensions: trusted/);
  assert.match((await run(['--revoke'])).stdout, /not trusted/);
});
