import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseCliArgs } from '../../src/cli/args.js';
import { main } from '../../src/cli/index.js';
import { help } from '../../src/cli/help.js';
import { writeFileAtomic } from '../../src/config/index.js';

test('CLI resolves workspace, config, log and HTML paths independently against the supplied cwd', () => {
  const cwd = resolve('elsewhere');
  const args = parseCliArgs(['--workspace', 'project', '--config=app.json', '--log=logs/run.log', '--html', 'trace.html'], cwd);
  assert.equal(args.configPath, join(cwd, 'app.json'));
  assert.throws(() => parseCliArgs(['--config', '  '], cwd), /--config/);
  assert.equal(args.workspace, join(cwd, 'project'));
  assert.equal(args.logPathOverride, join(cwd, 'logs', 'run.log'));
  assert.equal(args.htmlPath, join(cwd, 'trace.html'));
  const absolute = resolve('other');
  assert.equal(parseCliArgs([`--workspace=${absolute}`], cwd).workspace, absolute);
});

test('CLI rejects blank or invalid token limits; zero tokens remains unlimited', () => {
  for (const value of ['  ', '\t', 'NaN', 'Infinity', '-1']) {
    assert.throws(() => parseCliArgs(['--max-tokens', value]), /--max-tokens/);
  }
  assert.throws(() => parseCliArgs(['--max-tokens=1.5']), /--max-tokens/);
  assert.throws(() => parseCliArgs([`--max-tokens=${Number.MAX_SAFE_INTEGER + 1}`]), /--max-tokens/);
  assert.equal(parseCliArgs(['--max-tokens=0']).maxTokensOverride, 0);
});

test('watch exposes only ledger viewing and rejects the removed playback option', () => {
  for (const args of [['watch', '--speed', '1.5'], ['watch', '--speed=0.01']]) {
    assert.throws(() => parseCliArgs(args), /Unknown option: --speed/);
  }
  assert.match(help, /clawminions watch \[runDir\|latest\]/);
  assert.doesNotMatch(help, /\bmock\b|--speed/);
  assert.equal(parseCliArgs(['watch', 'latest', '--dump=receipt']).dumpPanel, 'receipt');
  assert.throws(() => parseCliArgs(['watch', '--dump=invalid']), /--dump must be/);
});

async function temporaryWorkspace(t: TestContext) {
  const workspace = await fs.mkdtemp(join(tmpdir(), 'claw-cli-lifecycle-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  return workspace;
}

test('Windows atomic replacement retries only transient rename failures, preserving the old file on failure', async t => {
  const dir = await temporaryWorkspace(t);
  const target = join(dir, 'settings.json');
  await fs.writeFile(target, 'original');
  const rename = fs.rename;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const temporaries = new Set<string>();
  let attempts = 0;
  let codes = Array<string>(10).fill('EBUSY');
  const mock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === target) {
      attempts++;
      temporaries.add(from);
      assert.equal(dirname(from), dir);
      assert.notEqual(from, target);
      assert.equal(await fs.readFile(target, 'utf8'), 'original');
      const code = codes.shift();
      if (code) throw Object.assign(new Error('rename failed'), { code });
    }
    return rename(from, to);
  });
  try {
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    await assert.rejects(writeFileAtomic(target, 'lost'), { code: 'EBUSY' });
    assert.ok(attempts > 1 && attempts < 10);
    assert.equal(temporaries.size, 1);
    assert.equal(await fs.readFile(target, 'utf8'), 'original');
    assert.deepEqual(await fs.readdir(dir), ['settings.json']);
    attempts = 0;
    codes = ['EIO'];
    await assert.rejects(writeFileAtomic(target, 'lost'), { code: 'EIO' });
    assert.equal(attempts, 1);
    assert.equal(temporaries.size, 2);
    assert.deepEqual(await fs.readdir(dir), ['settings.json']);
    attempts = 0;
    codes = ['EACCES', 'EPERM'];
    await writeFileAtomic(target, 'committed');
    assert.equal(attempts, 3);
    assert.equal(temporaries.size, 3);
    assert.equal(await fs.readFile(target, 'utf8'), 'committed');
    assert.deepEqual(await fs.readdir(dir), ['settings.json']);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

// A missing prompt fails inside initial.submit, after prepareInitialRun has bound the session.
async function initialArgs(t: TestContext, missingPrompt = true) {
  const workspace = await temporaryWorkspace(t);
  const config = join(workspace, 'config.json');
  await fs.writeFile(config, JSON.stringify({
    defaultModel: 'main',
    models: { main: { model: 'fixture', baseUrl: 'http://127.0.0.1:9/v1' } },
    ...(missingPrompt ? { promptFile: join(workspace, 'missing-prompt.txt') } : {}),
  }));
  return ['--config', config, '--workspace', workspace, 'start'];
}

test('an early TUI rejection wins over a concurrent submit error and still disposes the backend', async t => {
  const startupError = new Error('host failed before submit');
  let disposed = 0;
  await assert.rejects(main(await initialArgs(t), {
    isTTY: true,
    tui: async () => { throw startupError; },
    plugins: [() => () => { disposed++; }],
  }), error => error === startupError);
  assert.equal(disposed, 1);
});

test('submit failure cancels the custom TUI and observes its secondary rejection', async t => {
  let cancelled: unknown;
  await assert.rejects(main(await initialArgs(t), {
    isTTY: true,
    tui: async (_bridge, signal) => {
      assert.ok(signal);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      cancelled = signal.reason;
      throw new Error('host stopped after cancellation');
    },
  }), /missing-prompt\.txt/);
  assert.match(String(cancelled), /missing-prompt\.txt/);
});

test('failed submission never transfers terminal ownership to an uncancellable plugin host', async t => {
  let started = false;
  let disposed = false;
  await assert.rejects(main(await initialArgs(t), {
    isTTY: true,
    plugins: [api => {
      api.setTuiHost(async () => { started = true; });
      return () => { disposed = true; };
    }],
  }), /missing-prompt\.txt/);
  assert.equal(started, false);
  assert.equal(disposed, true);
});

test('failed submission does not attach the built-in TUI to stdin', async t => {
  const before = process.stdin.listenerCount('data');
  await assert.rejects(main(await initialArgs(t), { isTTY: true }), /missing-prompt\.txt/);
  assert.equal(process.stdin.listenerCount('data'), before);
});

test('plugin host receives the buffered start event and attaches before the first turn completes', async t => {
  let release!: () => void;
  const attached = new Promise<void>(resolve => { release = resolve; });
  const events: string[] = [];
  await main(await initialArgs(t, false), {
    isTTY: true,
    plugins: [api => {
      api.setRunner(() => ({
        async run(ctx) {
          await attached;
          await ctx.invoke('sleep', {});
          return {};
        },
      }));
      api.setTuiHost(async bridge => {
        await new Promise<void>(resolve => {
          bridge.onEvent(event => {
            events.push(event.type);
            if (event.type === 'runtime.complete') resolve();
          });
          release();
        });
      });
    }],
  });
  assert.equal(events.filter(type => type === 'runtime.start').length, 1);
  assert.ok(events.includes('runtime.complete'));
});
