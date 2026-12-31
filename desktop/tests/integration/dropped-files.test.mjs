import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLanRpcDispatcher } from '../../bridge/lan/lan-rpc.mjs';
import { stageDroppedFile } from '../../bridge/media/dropped-files.mjs';
import { createBridgeRpcHandler } from '../../bridge/rpc/rpc-handlers.mjs';

async function fixture(t) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'claw-drops-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, 'project');
  await mkdir(workspace);
  return { base, workspace, uploads: join(workspace, '.clawminions-uploads') };
}

test('attachment.stageFile routes local paths to the selected workspace, returning only a relative reference', async t => {
  const { workspace, base } = await fixture(t);
  await mkdir(join(workspace, 'docs'));
  const path = join(workspace, 'docs', '报告 1.md');
  await writeFile(path, '正文');
  const frames = [];
  const routes = [];
  const bridge = {
    workspace: base,
    resolveEntry(spec) {
      routes.push(spec);
      return { entry: { workspace } };
    },
  };
  const handleRpc = createBridgeRpcHandler({ bridge, getLan: () => null, emitFrame: frame => frames.push(frame) });
  const method = 'attachment.stageFile';
  const route = { workspaceKey: 'ws_1234567890abcdef', sessionKey: 'ws_1234567890abcdef__run-1' };
  const params = { path, ...route };
  await handleRpc({ id: '1', method, params });
  assert.deepEqual(routes, [route]);
  assert.deepEqual(frames[0].result, { path: 'docs/报告 1.md', name: '报告 1.md', bytes: 6 });
  assert.deepEqual(await readdir(workspace), ['docs']);
  await handleRpc({ id: '2', method, params: { path: join(base, 'missing.txt'), workspaceKey: route.workspaceKey } });
  assert.equal(frames[1].ok, false);
  assert.match(frames[1].error, /找不到/);
  assert.ok(!frames[1].error.includes(base));

  const dispatch = createLanRpcDispatcher({ bridge, handleRpc });
  await assert.rejects(handleRpc({ method, params }, true), { status: 403 });
  await assert.rejects(dispatch(method, params), { status: 403 });
  assert.equal(routes.length, 2);
});

test('concurrent external drops get distinct private copies and an isolated .gitignore', async t => {
  const { workspace, base, uploads } = await fixture(t);
  await writeFile(join(workspace, '.gitignore'), 'existing\n');
  const name = '报告 (1).csv';
  const source = join(base, name);
  await writeFile(source, 'sample');
  const [first, second] = await Promise.all([stageDroppedFile(workspace, source), stageDroppedFile(workspace, source)]);
  assert.notEqual(first.path, second.path);
  await writeFile(source, 'updated');
  for (const file of [first, second]) {
    assert.match(file.path, /^\.clawminions-uploads\/[\p{L}\p{N}_.-]+\.csv$/u);
    assert.equal(file.name, name);
    assert.equal(file.bytes, 6);
    assert.equal(await readFile(join(workspace, file.path), 'utf8'), 'sample');
  }
  assert.equal(await readFile(join(workspace, '.gitignore'), 'utf8'), 'existing\n');
  assert.equal(await readFile(join(uploads, '.gitignore'), 'utf8'), '*\n');
  if (process.platform !== 'win32') {
    assert.equal((await stat(uploads)).mode & 0o777, 0o700);
    assert.equal((await stat(join(workspace, first.path))).mode & 0o777, 0o600);
  }
  const next = await stageDroppedFile(workspace, source);
  assert.equal(await readFile(join(workspace, next.path), 'utf8'), 'updated');
});

test('invalid paths, directories, private files and oversized files never create uploads', async t => {
  const { workspace, base, uploads } = await fixture(t);
  await assert.rejects(stageDroppedFile(workspace, '../not-local'), /本地文件/);
  await assert.rejects(stageDroppedFile(workspace, base), /普通文件/);
  for (const root of [workspace, base]) {
    for (const name of ['.env.local', 'credentials.json', 'id_ed25519', 'priv.key', 'tokens.json']) {
      const source = join(root, name);
      await writeFile(source, 'private');
      await assert.rejects(stageDroppedFile(workspace, source), /私密/);
    }
    for (const dir of ['.git', '.clawminions', 'node_modules', '.hidden']) {
      await mkdir(join(root, dir));
      const source = join(root, dir, 'data.txt');
      await writeFile(source, 'private');
      await assert.rejects(stageDroppedFile(workspace, source), /保留目录/);
    }
  }
  const large = join(base, 'large.dat');
  await writeFile(large, '');
  await truncate(large, 16 * 1024 * 1024 + 1);
  await assert.rejects(stageDroppedFile(workspace, large), /16 MiB/);
  await assert.rejects(stat(uploads), { code: 'ENOENT' });
});

test('drops never follow linked sources, upload directories or ignore files', async t => {
  const { workspace, base, uploads } = await fixture(t);
  const outside = join(base, 'outside');
  await mkdir(outside);
  const source = join(outside, 'public.txt');
  await writeFile(source, 'data');
  const alias = join(workspace, 'alias');
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, alias, type);
  await assert.rejects(stageDroppedFile(workspace, join(alias, 'public.txt')), /链接/);
  await symlink(outside, uploads, type);
  await assert.rejects(stageDroppedFile(workspace, source), /链接/);
  await assert.rejects(stat(join(outside, '.gitignore')), { code: 'ENOENT' });
  await rm(uploads);
  await mkdir(uploads);
  const ignore = join(uploads, '.gitignore');
  await writeFile(ignore, '!keep\n');
  await assert.rejects(stageDroppedFile(workspace, source), /\.gitignore/);
  assert.equal(await readFile(ignore, 'utf8'), '!keep\n');
  await rm(ignore);
  const elsewhere = join(base, 'elsewhere');
  await writeFile(elsewhere, '*\n');
  await link(elsewhere, ignore);
  await assert.rejects(stageDroppedFile(workspace, source), /\.gitignore/);
  assert.deepEqual(await readdir(uploads), ['.gitignore']);
});
