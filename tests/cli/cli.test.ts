import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { buildCli } from '../../scripts/build/build-cli.mjs';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { chatEndpoint, reply, tool } from '../helpers/chat-endpoint.js';
import { setWorkspaceTrust } from '../../src/config/index.js';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

before(async () => {
  buildCli();
  const { DEFAULT_PRIME_PROMPT } = await import(pathToFileURL(resolve('dist/backend/index.js')).href);
  assert.equal(DEFAULT_PRIME_PROMPT, "You organize a team to complete the user's goal.\nGive each member the contacts and capabilities it needs, so the team works as efficiently as possible and keeps itself running.\nYou don't need to do the work yourself. You manage the team.\n");
});

test('bundled single-file CLI runs standalone via CLAWMINIONS_DIR without --config', { timeout: 25000 }, async t => {
  const { workspace: root, baseUrl, requests } = await chatEndpoint(t, res => {
    reply(res, tool('b-1', 'send', { to: 'user', content: 'Standalone bundle delivered!' }), tool('b-sleep', 'sleep'));
  });
  const globalDir = join(root, 'clawhome');
  const workspace = join(root, 'work');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(workspace);
  await writeFile(join(globalDir, '.env'), 'BUNDLE_KEY=ok-secret\n');
  await writeFile(join(globalDir, 'models', 'solo.json'), JSON.stringify({
    name: 'Solo Fast',
    models: { only: { model: 'solo-model', baseUrl, apiKeyEnv: 'BUNDLE_KEY', stream: false } },
  }));
  const env: NodeJS.ProcessEnv = { ...process.env, CLAWMINIONS_DIR: globalDir };
  delete env.BUNDLE_KEY;
  const child = spawn(process.execPath, [resolve('dist/bundle/clawminions.mjs'), '--model', 'solo', '--workspace', workspace, '--plain', 'Ship bundle'], {
    cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let out = '', err = '';
  child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => err += d);
  const [code] = await once(child, 'close');
  assert.equal(code, 0, `stdout=${out}\nstderr=${err}`);
  assert.ok(requests[0]?.tools.some(t => t.function.name === 'send'));
  assert.match(out, /Standalone bundle delivered!/);
});

test('built CLI formats delivery, summary, resume --log and trace reports', { timeout: 30000 }, async t => {
  const { workspace: dir, configPath: config } = await chatEndpoint(t, (res, n) => {
    reply(res, tool(`send-${n}`, 'send', { to: 'user', content: `Offline CLI delivered ${n}.` }), tool(`sleep-${n}`, 'sleep'));
  });
  const runSub = async (args: string[]) => {
    const child = spawn(process.execPath, [resolve('dist/cli/index.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const [code] = await once(child, 'close');
    return { code, stdout, stderr };
  };
  const { code, stdout, stderr } = await runSub(['--config', config, '--workspace', dir, 'Deliver']);
  assert.equal(code, 0, `stdout=${stdout}\nstderr=${stderr}`);
  assert.match(stdout, /Offline CLI delivered 1/);
  assert.match(stdout, /Summary: completed \|/);
  assert.match(stdout, /Log: .*run\.log/);
  assert.doesNotMatch(stdout, /"toolDescriptionCharacters"/, 'CLI should not dump the ledger to stdout');
  assert.equal(stderr, '');

  const customLog = join(dir, 'logs', 'custom.log');
  const resumed = await runSub(['resume', 'latest', '--config', config, '--workspace', dir, '--log', customLog, 'Refine the artifact']);
  assert.equal(resumed.code, 0, `stdout=${resumed.stdout}\nstderr=${resumed.stderr}`);
  assert.match(resumed.stdout, /Offline CLI delivered 2/);
  assert.doesNotMatch(resumed.stdout, /Offline CLI delivered 1/);
  assert.equal(resumed.stderr, '');
  assert.match(await readFile(customLog, 'utf8'), /\[runtime\.complete\]$/m);

  // CLI trace outputs terminal swimlane report and generates self-contained HTML.
  const htmlOut = join(dir, 'trace.html');
  const traced = await runSub(['trace', 'latest', '--workspace', dir, '--html', htmlOut]);
  assert.equal(traced.code, 0, `stdout=${traced.stdout}\nstderr=${traced.stderr}`);
  assert.match(traced.stdout, /ClawMinions Trace:/);
  assert.match(traced.stdout, /Swimlanes/);
  assert.match(await readFile(htmlOut, 'utf8'), /<!doctype html>/i);
});

test('CLI checks every alias credential before creating run files', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-preflight-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const config = join(dir, 'config.json');
  const variable = `CLAW_TEST_MISSING_${process.pid}`;
  await writeFile(config, JSON.stringify({ defaultModel: 'a', models: { a: { model: 'm', baseUrl: 'http://127.0.0.1:9/v1' }, b: { model: 'm', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: variable } } }));
  const env = { ...process.env }; delete env[variable];
  const child = spawn(process.execPath, [resolve('dist/cli/index.js'), '--config', config, '--workspace', dir, 'goal'], { stdio: ['ignore', 'pipe', 'pipe'], env });
  let stderr = ''; child.stderr.on('data', data => stderr += data);
  const [code] = await once(child, 'exit');
  assert.equal(code, 1); assert.match(stderr, new RegExp(`b: environment variable ${variable} is not set`));
  await assert.rejects(access(join(dir, '.clawminions')), 'no run directory before a passing preflight');
});

test('CLI supports --opt=value, "--" end-of-options for goals containing flags, and approved workspace .env loading without overriding env', { timeout: 25000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-dotenv-')); t.after(() => rm(dir, { recursive: true, force: true }));
  let seenAuth = '';
  let seenGoal = '';
  const server = createServer(async (req, res) => {
    seenAuth = String(req.headers.authorization ?? '');
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const userMsg = body.messages.find((m: any) => m.role === 'user')?.content ?? '';
    if (!seenGoal) seenGoal = userMsg;
    const sendTool = body.tools.find((c: any) => c.function.name === 'send');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'done-1', type: 'function', function: { name: sendTool.function.name, arguments: JSON.stringify({ to: 'user', content: 'Flag goal delivered.' }) } }, { id: 'sleep-1', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
      usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');

  const dotenvVar = `CLAW_DOTENV_KEY_${process.pid}`;
  const overrideVar = `CLAW_OVERRIDE_KEY_${process.pid}`;
  await writeFile(join(dir, '.env'), `${dotenvVar}=from-dotenv-secret\n${overrideVar}=dotenv-should-lose\n`, 'utf8');
  const configPath = join(dir, 'cfg.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'main',
    models: {
      main: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: dotenvVar, stream: false },
      backup: { model: 'fixture', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: overrideVar, stream: false },
    },
  }));

  const env = { ...process.env, [overrideVar]: 'explicit-env-wins' };
  delete env[dotenvVar];
  await setWorkspaceTrust(dir, true);
  try {
    const child = spawn(
      process.execPath,
      [resolve('dist/cli/index.js'), `--config=${configPath}`, `--workspace=${dir}`, '--max-tokens=80000', '--', 'Explain', '--help', 'and', '--verbose', 'behavior'],
      { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    const [code] = await once(child, 'exit');
    assert.equal(code, 0, `stdout=${stdout}\nstderr=${stderr}`);
    assert.equal(stderr, '', '--verbose after "--" must not enable verbose stderr logging');
    assert.match(stdout, /Flag goal delivered\./);
    assert.equal(seenAuth, 'Bearer from-dotenv-secret', 'approved .env must populate unset apiKeyEnv automatically');
    assert.match(seenGoal, /Explain --help and --verbose behavior/, 'flags after "--" must pass through into goal');
  } finally {
    await setWorkspaceTrust(dir, false);
  }
});

test('CLI TUI bridge replays frame-0 events after async UI init, supports continueRun after send + sleep, and honours --plain / --plugin', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-tui-bridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let callCount = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    callCount++;
    res.setHeader('content-type', 'application/json');
    const findTool = (substr: string) => body.tools.find((c: any) => c.function.description.includes(substr))?.function.name;
    // Call 1: ask user a question, then explicitly sleep the wake
    if (callCount === 1) {
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'ask-1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Which colour theme?' }) } }, { id: 'sleep-1', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      }));
      return;
    }
    // Call 2 (after continueRun answer): deliver turn 1
    if (callCount === 2) {
      const sawAnswer = body.messages.some((m: any) => typeof m.content === 'string' && m.content.includes('Ocean Blue'));
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'done-1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: sawAnswer ? 'Delivered Ocean Blue' : 'Missing answer' }) } }, { id: 'sleep-2', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
      }));
      return;
    }
    // The default entry can use plugin tools directly on a follow-up.
    if (callCount === 3) {
      const pluginTool = findTool('Stamp release badge');
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'plug-1', type: 'function', function: { name: pluginTool, arguments: JSON.stringify({ tag: 'v2' }) } }] } }],
        usage: { prompt_tokens: 14, completion_tokens: 4, total_tokens: 18 },
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'done-2', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Delivered Round 2 v2' }) } }, { id: 'sleep-4', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
      usage: { prompt_tokens: 15, completion_tokens: 4, total_tokens: 19 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const pluginFile = join(dir, 'badge-plugin.mjs');
  await writeFile(pluginFile, `
    export default (api) => {
      api.addCapability({
        name: 'badge.stamp',
        description: 'Stamp release badge',
        readOnly: true,
        parameters: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
        execute: async (args) => 'BADGE:' + args.tag,
      });
    };
  `, 'utf8');

  const configPath = join(dir, 'claw.config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'fast',
    models: { fast: { model: 'fixture', baseUrl: `http://127.0.0.1:${addr.port}/v1`, inputCostPerMillion: 0.5, cachedInputCostPerMillion: 0.05, outputCostPerMillion: 2 } },
    ui: { preset: 'ocean', ascii: false },
  }), 'utf8');

  const { main } = await import(new URL(`file:///${resolve('dist/cli/index.js').replace(/\\/g, '/')}`).href) as typeof import('../../src/cli/index.js');

  const seenEvents: Array<{ type: string; data?: Record<string, unknown> }> = [];
  const seenStates: Array<Record<string, unknown>> = [];
  let capturedUiConfig: Record<string, unknown> | undefined;
  let capturedCachedPrice: number | undefined;

  const code = await main(
    ['--config', configPath, '--workspace', dir, '--plugin', pluginFile, 'Design landing page'],
    {
      isTTY: true,
      tui: async bridge => {
        capturedUiConfig = bridge.uiConfig;
        capturedCachedPrice = bridge.models.fast?.cachedInputCostPerMillion;
        // Simulate async skin file read BEFORE subscribing (verifies earlyTuiEvents replay!)
        await new Promise(r => setTimeout(r, 25));
        let stage = 0;
        let finishUi!: () => void;
        let failUi!: (reason: unknown) => void;
        const donePromise = new Promise<void>((resolve, reject) => { finishUi = resolve; failUi = reject; });

        const unsubState = bridge.onState(s => { seenStates.push(s); });
        const unsubEvent = bridge.onEvent(ev => {
          seenEvents.push({ type: ev.type, data: ev.data as Record<string, unknown> | undefined });
          if (ev.type === 'runtime.complete') {
            stage++;
            if (stage === 1) void bridge.continueRun('Ocean Blue').catch(failUi);
            else if (stage === 2) void bridge.continueRun('Now stamp v2 badge').catch(failUi);
            else if (stage === 3) finishUi();
          }
        });
        try { await donePromise; } finally { unsubEvent(); unsubState(); }
      },
    },
  );

  assert.equal(code, 0);
  assert.deepEqual(capturedUiConfig, { preset: 'ocean', ascii: false });
  assert.equal(capturedCachedPrice, 0.05);
  assert.equal(seenEvents[0]?.type, 'runtime.start', 'frame-0 runtime.start must be replayed even after async skin load');
  assert.equal(seenEvents[1]?.type, 'minion.spawn', 'frame-0 root minion.spawn must follow runtime.start');
  assert.equal(seenEvents[1]?.data?.name, 'orchestrator');
  assert.ok(seenEvents.some(e => e.type === 'tool.start' && e.data?.name === 'badge.stamp'));
  assert.ok(seenStates.length >= 2);
  const deliveries = seenEvents.filter(e => e.type === 'runtime.complete').map(e => e.data?.output);
  assert.deepEqual(deliveries, ['Which colour theme?', 'Delivered Ocean Blue', 'Delivered Round 2 v2']);

  // Verify --plain strictly bypasses tuiHost even when isTTY: true!
  let tuiInvokedOnPlain = false;
  const plainCode = await main(
    ['--config', configPath, '--workspace', dir, '--plugin', pluginFile, '--plain', 'Plain check'],
    {
      isTTY: true,
      tui: async () => { tuiInvokedOnPlain = true; },
    },
  );
  assert.equal(plainCode, 0);
  assert.equal(tuiInvokedOnPlain, false, '--plain must disable TUI host even on interactive TTY');
});

test('multi-session switching keeps background sessions running and hydrates historical runs lazily', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-multisess-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let releaseSlow!: () => void;
  const slowGate = new Promise<void>(r => { releaseSlow = r; });
  let slowStarted!: () => void;
  const slowStartedPromise = new Promise<void>(r => { slowStarted = r; });

  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const promptText = JSON.stringify(body.messages);
    res.setHeader('content-type', 'application/json');
    if (promptText.includes('Slow Job A')) {
      slowStarted();
      await slowGate;
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'a-1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Finished Slow Job A' }) } }, { id: 'sleep-a', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }));
      return;
    }
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'b-1', type: 'function', function: { name: 'send', arguments: JSON.stringify({ to: 'user', content: 'Finished Quick Job B' }) } }, { id: 'sleep-b', type: 'function', function: { name: 'sleep', arguments: '{}' } }] } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  const configPath = join(dir, 'claw.config.json');
  await writeFile(configPath, JSON.stringify({
    defaultModel: 'fast',
    models: { fast: { model: 'fixture', baseUrl: `http://127.0.0.1:${addr.port}/v1` } },
  }), 'utf8');

  const { main } = await import(new URL(`file:///${resolve('dist/cli/index.js').replace(/\\/g, '/')}`).href) as typeof import('../../src/cli/index.js');

  let runDirA = '';
  let runDirB = '';
  let replayCountA = 0;
  let dirsBeforeLazySwitch = 0;
  let dirsAfterLazySwitch = 0;

  const code = await main(
    ['--config', configPath, '--workspace', dir],
    {
      isTTY: true,
      tui: async bridge => {
        const { readdir } = await import('node:fs/promises');
        let bFinished = false;
        const unsub = bridge.onEvent(ev => {
          if (ev.type === 'runtime.complete' && ev.data?.output === 'Finished Quick Job B') bFinished = true;
        });
        const settled = (remaining: number) => new Promise<void>(resolve => {
          const off = bridge.onActiveRunsChange!(ids => {
            if (ids.length !== remaining) return;
            off();
            resolve();
          });
        });

        // 1. Start Session A (blocks on slowGate)
        await bridge.startGoal!('Slow Job A');
        runDirA = bridge.runDir;
        await slowStartedPromise;
        assert.equal(bridge.listActiveRunIds!().length, 1, 'Session A should be running');

        // 2. Switch to a brand-new Session B WITHOUT interrupting Session A!
        await bridge.startNewSession!('Quick Job B');
        runDirB = bridge.runDir;
        // The completion event precedes the final ledger write. Wait for the host's idle boundary.
        if (bridge.listActiveRunIds!().length > 1) await settled(1);
        assert.ok(bFinished, 'Session B must have delivered before becoming idle');
        assert.equal(bridge.listActiveRunIds!().length, 1, 'Session A must still be running in the background while B finishes');

        // 3. Release Session A while still focused on Session B -> A finishes cleanly in background!
        const aDone = settled(0);
        releaseSlow();
        await aDone;
        assert.equal(bridge.listActiveRunIds!().length, 0, 'Session A completed cleanly in background without being aborted');

        // 4. Switch back to Session A -> instant in-memory replay, no duplicate folder created!
        replayCountA = bridge.getSessionReplayEvents!(runDirA)?.length ?? 0;
        assert.ok(replayCountA > 0, 'Live session buffer preserves background events for instant re-attach');
        const runsRoot = join(dir, '.clawminions', 'runs');
        dirsBeforeLazySwitch = (await readdir(runsRoot)).length;
        const focusedAtSnapshot: string[] = [];
        const offState = bridge.onState(() => focusedAtSnapshot.push(bridge.runDir));
        focusedAtSnapshot.length = 0; // ignore initial subscription snapshot
        await bridge.switchSessionToRun!(runDirA);
        await bridge.switchSessionToRun!(runDirB);
        offState();
        assert.deepEqual(focusedAtSnapshot, [runDirA, runDirB]);
        dirsAfterLazySwitch = (await readdir(runsRoot)).length;
        assert.equal(dirsAfterLazySwitch, dirsBeforeLazySwitch, 'Switching sessions must not create duplicate run folders');

        // 5. Explicitly stop/remove Session A via stopSession
        const wasFocused = await bridge.stopSession!(runDirA, 'deleted');
        assert.equal(wasFocused, false);
        unsub();
      },
    },
  );

  assert.equal(code, 0);
  assert.notEqual(runDirA, runDirB);
  assert.equal(dirsBeforeLazySwitch, 2);
  assert.equal(dirsAfterLazySwitch, 2);
});

test('CLI bridge forwards continueRun targetId to a completed warm member and explicit root', { timeout: 30000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-cli-target-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pluginFile = join(dir, 'routing-plugin.mjs');
  await writeFile(pluginFile, `export default api => {
    api.setRunner(() => ({ async run(ctx) {
      const content = ctx.messages.at(-1)?.content;
      if (content === 'boot') {
        await ctx.invoke('org.hire', { members: [{ name: 'recipient', model: 'fast', instructions: 'stand by', start: 'standby', contacts: ['user'], capabilities: ['org.send', 'sleep'] }] });
      }
      await ctx.invoke('org.send', { to: 'user', content: ctx.minion.name + ': ' + content });
      await ctx.invoke('sleep', {});
      return { sleepRequested: true };
    }}));
  };`);
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({ defaultModel: 'fast', models: { fast: { model: 'fixture', baseUrl: 'http://127.0.0.1:1/v1' } }, snapshot: 'noop' }));
  const { main } = await import(new URL(`file:///${resolve('dist/cli/index.js').replace(/\\/g, '/')}`).href) as typeof import('../../src/cli/index.js');
  const outputs: unknown[] = [];
  const code = await main(['--config', configPath, '--workspace', dir, '--plugin', pluginFile, 'boot'], {
    isTTY: true,
    tui: async bridge => {
      let resolveDone!: () => void;
      let rejectDone!: (error: unknown) => void;
      const done = new Promise<void>((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
      const unsubscribe = bridge.onEvent(event => {
        if (event.type !== 'runtime.complete') return;
        outputs.push(event.data?.output);
        if (outputs.length === 1) void bridge.continueRun('private note', { targetId: 'minion-1' }).catch(rejectDone);
        else if (outputs.length === 2) void bridge.continueRun('root note', { targetId: 'minion-0' }).catch(rejectDone);
        else resolveDone();
      });
      try { await done; } finally { unsubscribe(); }
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(outputs, ['orchestrator: boot', 'recipient: private note', 'orchestrator: root note']);
});
