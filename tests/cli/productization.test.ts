import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildSystemPrompt,
  createSkillCapability,
  ensureClawHomeScaffold,
  listRecentRuns,
  loadClawEnvironment,
  loadConfig,
  main,
  migrateLegacyWorkspaceState,
  pruneOldRuns,
  OpenAIAdapter,
  parseJsonc,
  parseModelProfileObject,
  resolveSkin,
} from '../../src/index.js';
import {
  createStyler,
  renderMarkdownLines,
  Store,
  stripAnsi,
} from '../../src/tui/index.js';
import { KeyParser, LineEditor } from '../../src/tui/term/keys.js';
import { BridgeSource } from '../../src/tui/source/bridge-source.js';
import { runInlineApp } from '../../src/tui/ui/inline.js';

test('dual-layer ~/.clawminions + .clawminions discovery: migrates local config, scans models/limits/plugins/mcp/skills, and lazily checks keys', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-home-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'global-home');
  const workspace = join(root, 'project-ws');
  await mkdir(workspace, { recursive: true });

  // Legacy claw.config.local.json in workspace migrates cleanly into globalDir on first scaffold (including top-level model defaults)
  await writeFile(join(workspace, 'claw.config.local.json'), JSON.stringify({
    defaultModel: 'planner',
    protocol: 'openai-chat',
    baseUrl: 'http://127.0.0.1:9999/v1',
    apiKey: 'sk-migrated-top',
    headers: { 'X-Migrated': '1' },
    maxTokens: 4096,
    models: {
      planner: { model: 'legacy-planner' },
    },
    limits: { maxTokens: 320_000, maxConcurrent: 6 },
    maxSteps: 18,
  }), 'utf8');

  const scaffoldRes = await ensureClawHomeScaffold(globalDir, { importFromDir: workspace });
  assert.equal(scaffoldRes.importedFromLocal, true);

  // Add a second multi-model profile in global models/ with an unset env var (must NOT block startup if inactive!)
  await writeFile(join(globalDir, 'models', 'unconfigured-cloud.json'), JSON.stringify({
    name: 'Cloud Dual',
    description: 'Requires missing key',
    defaultModel: 'arch',
    models: {
      arch: { model: 'cloud-1', apiKeyEnv: 'CLAW_NEVER_SET_ENV_999' },
      fast: { model: 'cloud-2', apiKeyEnv: 'CLAW_NEVER_SET_ENV_999' },
    },
  }), 'utf8');

  // Add a project-specific 2-model profile in <workspace>/.clawminions/models/ + project skill + global skill + MCP
  const projClaw = join(workspace, '.clawminions');
  await mkdir(join(projClaw, 'models'), { recursive: true });
  await mkdir(join(projClaw, 'skills', 'code-audit', 'references'), { recursive: true });
  await mkdir(join(globalDir, 'skills', 'code-audit'), { recursive: true });
  await mkdir(join(globalDir, 'skills', 'release-notes'), { recursive: true });
  await mkdir(join(globalDir, 'mcp'), { recursive: true });
  await mkdir(join(globalDir, 'plugins', 'sub-plug'), { recursive: true });

  await writeFile(join(projClaw, 'models', 'team-two.json'), JSON.stringify({
    name: 'Project Dual Team',
    description: 'Custom two-role setup',
    defaultModel: 'lead',
    models: {
      lead: { model: 'm-lead', description: 'Architecture & review', baseUrl: 'http://127.0.0.1:9999/v1' },
      maker: { model: 'm-maker', description: 'Implementation', baseUrl: 'http://127.0.0.1:9999/v1' },
    },
    meta: { companionLimits: 'heavy' },
  }), 'utf8');

  await writeFile(join(globalDir, 'skills', 'code-audit', 'SKILL.md'), `---\nname: code-audit\ndescription: Global audit\n---\nGlobal body\n`, 'utf8');
  await writeFile(join(projClaw, 'skills', 'code-audit', 'SKILL.md'), `---\nname: code-audit\ndescription: Project-specific audit checklist\n---\nRead references/rules.md first.\n`, 'utf8');
  await writeFile(join(projClaw, 'skills', 'code-audit', 'references', 'rules.md'), 'Rule 1: Fast, accurate, cheap.\n', 'utf8');
  await writeFile(join(globalDir, 'skills', 'release-notes', 'SKILL.md'), `---\nname: release-notes\ndescription: Draft concise changelog entries\n---\nGroup changes by user impact.\n`, 'utf8');

  await writeFile(join(globalDir, 'mcp', 'docs-http.json'), JSON.stringify({
    url: 'http://127.0.0.1:19999/mcp',
    headers: { Authorization: 'Bearer ${TEST_MCP_TOKEN}' },
    description: 'Documentation server',
  }), 'utf8');

  await writeFile(join(globalDir, 'plugins', 'sub-plug', 'package.json'), JSON.stringify({
    name: 'custom-sub-plugin',
    main: 'entry.mjs',
  }), 'utf8');
  await writeFile(join(globalDir, 'plugins', 'sub-plug', 'entry.mjs'), 'export default () => {};\n', 'utf8');

  const envObj = { ...process.env, TEST_MCP_TOKEN: 'interpolated-secret' };
  delete envObj.CLAW_NEVER_SET_ENV_999;

  const env = await loadClawEnvironment({ workspace, globalDir, scaffold: false, env: envObj });
  assert.equal(env.activeProfile?.id, 'default', 'migrated default profile selected');
  assert.equal(env.activeProfile?.models.planner?.baseUrl, 'http://127.0.0.1:9999/v1', 'migrated top-level baseUrl inherited');
  assert.equal(env.activeProfile?.models.planner?.apiKey, 'sk-migrated-top', 'migrated top-level apiKey inherited');
  assert.deepEqual(env.activeProfile?.models.planner?.headers, { 'X-Migrated': '1' }, 'migrated top-level headers inherited');
  assert.equal(env.activeProfile?.models.planner?.maxTokens, 4096, 'migrated top-level maxTokens inherited');
  assert.equal(env.limitsConfig.limits?.maxTokens, 320_000, 'migrated limits.json loaded');
  assert.equal(env.limitsConfig.maxSteps, 18);

  const cloudProf = env.profiles.find(p => p.id === 'unconfigured-cloud');
  assert.ok(cloudProf);
  assert.equal(cloudProf.ready, false);
  assert.deepEqual(cloudProf.missingEnv, ['CLAW_NEVER_SET_ENV_999']);

  const projProf = env.profiles.find(p => p.id === 'team-two');
  assert.ok(projProf);
  assert.equal(projProf.source, 'project');
  assert.deepEqual(projProf.meta, { companionLimits: 'heavy' });

  // Project skill overrides global skill with same name, and skill.load lists bundled assets
  assert.equal(env.skills.length, 2);
  const auditSkill = env.skills.find(s => s.name === 'code-audit')!;
  assert.equal(auditSkill.source, 'project');
  assert.equal(auditSkill.description, 'Project-specific audit checklist');

  const skillCap = createSkillCapability(() => env.skills);
  const loadedSkill = await skillCap.execute({ name: 'code-audit' }, {
    minionId: 'm-0',
    workspace,
    signal: new AbortController().signal,
    runtime: null as never,
    emit: () => {},
  }) as { instructions: string; bundledFiles: string[] };
  assert.match(loadedSkill.instructions, /Read references\/rules\.md first/);
  assert.deepEqual(loadedSkill.bundledFiles, ['references/rules.md']);

  // Static system prompt advertises skills ONLY when minion holds skill.load (preserving KV cache & 0 leaf bloat)
  const promptWithSkill = buildSystemPrompt({
    minion: { id: 'm-0', name: 'initial', model: 'lead', instructions: 'Prime.', capabilities: [{ name: 'skill', delegable: true }, { name: 'spawn', delegable: true }], status: 'running', history: [] },
    workspace,
    capabilities: [skillCap],
    availableSkills: env.skills.map(s => ({ name: s.name, description: s.description })),
  });
  assert.match(promptWithSkill, /Available skills.*code-audit \(Project-specific audit checklist\)/);

  const leafPromptWithoutSkill = buildSystemPrompt({
    minion: { id: 'm-1', name: 'leaf', model: 'maker', instructions: 'Leaf.', capabilities: [], status: 'running', history: [] },
    workspace,
    capabilities: [],
    availableSkills: env.skills.map(s => ({ name: s.name, description: s.description })),
  });
  assert.doesNotMatch(leafPromptWithoutSkill, /Available skills/);

  // MCP ${VAR} env interpolation & subdirectory plugin discovery
  assert.equal(env.mcpServers[0]?.config.headers?.Authorization, 'Bearer interpolated-secret');
  assert.equal(env.plugins[0]?.id, 'sub-plug');
  assert.equal(env.plugins[0]?.name, 'custom-sub-plugin');
});

test('zero-arg interactive standby TUI: /model switches profile + triggers plugin companion-limits hook, /skill:<name> invokes skill, /trace exports HTML', { timeout: 30000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-standby-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(join(globalDir, 'plugins'), { recursive: true });
  await mkdir(join(globalDir, 'skills', 'doc-writer'), { recursive: true });
  await mkdir(workspace, { recursive: true });

  const seenModels: string[] = [];
  const seenPrompts: string[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    seenModels.push(body.model);
    const userMsg = body.messages.filter((m: any) => m.role === 'user').at(-1)?.content ?? '';
    seenPrompts.push(String(userMsg));
    const sendTool = body.tools.find((c: any) => c.function.name === 'send');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: `done-${seenModels.length}`,
            type: 'function',
            function: { name: sendTool.function.name, arguments: JSON.stringify({ to: 'user', content: `## Result\n\nHandled by **${body.model}**` }) },
          }, {
            id: `sleep-${seenModels.length}`,
            type: 'function',
            function: { name: 'sleep', arguments: '{}' },
          }],
        },
      }],
      usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

  // Two model profiles in ~/.clawminions/models/
  await writeFile(join(globalDir, 'models', 'alpha.json'), JSON.stringify({
    name: 'Alpha Trio',
    defaultModel: 'planner',
    models: {
      planner: { model: 'alpha-planner-v1', baseUrl, stream: false },
      worker: { model: 'alpha-worker-v1', baseUrl, stream: false },
    },
  }), 'utf8');

  const proLimitsFile = join(globalDir, 'pro-limits.json');
  await writeFile(proLimitsFile, JSON.stringify({
    limits: { maxTokens: 777_000, maxConcurrent: 8 },
  }), 'utf8');

  await writeFile(join(globalDir, 'models', 'omega.json'), JSON.stringify({
    name: 'Omega Custom Dual',
    description: 'Two custom roles with companion budget metadata',
    defaultModel: 'chief',
    models: {
      chief: { model: 'omega-chief-v2', description: 'Chief architect', baseUrl, stream: false },
      builder: { model: 'omega-builder-v2', description: 'Fast builder', baseUrl, stream: false },
    },
    meta: { limitsPath: proLimitsFile },
  }), 'utf8');

  // User plugin in ~/.clawminions/plugins/ that auto-switches limits JSON when model profile changes + adds /ping command
  await writeFile(join(globalDir, 'plugins', 'auto-budget.mjs'), `
    export default (api) => {
      api.onModelSwitch(async ({ profile, loadLimitsFile, setLimits }) => {
        if (profile.meta && typeof profile.meta.limitsPath === 'string') {
          const companion = await loadLimitsFile(profile.meta.limitsPath);
          setLimits(companion);
        }
      });
      api.addCommand({
        name: 'ping-plugin',
        description: 'Verify custom plugin command',
        execute: (args, ctx) => \`PONG:\${ctx.activeProfileId}:\${ctx.getLimits().limits?.maxTokens}:\${args}\`,
      });
    };
  `, 'utf8');

  // User skill in ~/.clawminions/skills/doc-writer/SKILL.md
  await writeFile(join(globalDir, 'skills', 'doc-writer', 'SKILL.md'), `---
name: doc-writer
description: Write crisp technical documentation
---
Always include an Overview section.
`, 'utf8');

  const prevEnv = process.env.CLAWMINIONS_DIR;
  process.env.CLAWMINIONS_DIR = globalDir;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.CLAWMINIONS_DIR;
    else process.env.CLAWMINIONS_DIR = prevEnv;
  });

  class FakeOut extends Writable {
    columns = 110;
    rows = 30;
    isTTY = true;
    data = '';
    override _write(chunk: Buffer | string, _enc: BufferEncoding, cb: () => void): void {
      this.data += chunk.toString();
      cb();
    }
  }
  const stdout = new FakeOut();
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() { return stdin; } });
  const io = { stdin: stdin as unknown as NodeJS.ReadStream, stdout: stdout as unknown as NodeJS.WriteStream };

  let storeRef!: Store;
  const cliPromise = main(['--workspace', workspace], {
    isTTY: true,
    tui: async bridge => {
      // Verify no .clawminions/runs directory was created yet on zero-arg standby entry!
      await assert.rejects(access(join(workspace, '.clawminions', 'runs')));
      const source = new BridgeSource(bridge);
      storeRef = new Store(source.prices, 0);
      const skin = resolveSkin({ language: 'en', style: 'plain' }, { WT_SESSION: '1', NO_COLOR: '1' });
      await runInlineApp({ store: storeRef, source, initialSkin: skin, persist: false, io });
    },
  });

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 500 && !cond(); i++) await new Promise(r => setTimeout(r, 10));
    assert.ok(cond(), `Timed out waiting. Output tail:\n${stripAnsi(stdout.data).slice(-800)}`);
  };
  const sendLine = async (line: string) => {
    stdin.write(line + '\r');
    await new Promise(r => setTimeout(r, 50));
  };

  await until(() => stripAnsi(stdout.data).includes('model: Alpha Trio'));

  // Switch model profile via /model -> triggers auto-budget.mjs onModelSwitch -> maxTokens becomes 777,000!
  await sendLine('/model omega');
  await until(() => stripAnsi(stdout.data).includes('Model profile: omega (Omega Custom Dual)'));

  // Verify custom plugin slash command sees new profile & plugin-applied companion limits!
  await sendLine('/ping-plugin hello');
  await until(() => stripAnsi(stdout.data).includes('PONG:omega:777000:hello'));

  // Invoke /skill:doc-writer directly from standby!
  await sendLine('/skill:doc-writer Summarize architecture');
  await until(() => storeRef.getSnapshot().view.status === 'completed');

  assert.deepEqual(seenModels, ['omega-chief-v2']);
  assert.match(seenPrompts[0]!, /\[Skill: doc-writer/);
  assert.match(seenPrompts[0]!, /Always include an Overview section/);
  assert.match(seenPrompts[0]!, /Summarize architecture/);

  // Export HTML trace via /trace
  await sendLine('/trace my-trace.html');
  await until(() => stripAnsi(stdout.data).includes('Trace HTML:'));
  const htmlContent = await readFile(join(workspace, 'my-trace.html'), 'utf8');
  assert.match(htmlContent, /<!doctype html>/i);

  // Verify settings.json persisted activeModelProfile = "omega"
  const savedSettings = JSON.parse(await readFile(join(globalDir, 'settings.json'), 'utf8'));
  assert.equal(savedSettings.activeModelProfile, 'omega');

  await sendLine('/exit');
  const exitCode = await cliPromise;
  assert.equal(exitCode, 0);
});

test('bundled single-file CLI (dist/bundle/clawminions.mjs) runs standalone via CLAWMINIONS_DIR without --config', { timeout: 25000 }, async t => {
  execFileSync(process.execPath, ['scripts/build/build-bundle.mjs'], { cwd: process.cwd() });
  const root = await mkdtemp(join(tmpdir(), 'claw-bundle-e2e-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'clawhome');
  const workspace = join(root, 'work');
  await mkdir(join(globalDir, 'models'), { recursive: true });
  await mkdir(workspace, { recursive: true });
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const sendTool = body.tools.find((c: any) => c.function.name === 'send');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'b-1',
            type: 'function',
            function: { name: sendTool.function.name, arguments: JSON.stringify({ to: 'user', content: 'Standalone bundle delivered!' }) },
          }, {
            id: 'b-sleep',
            type: 'function',
            function: { name: 'sleep', arguments: '{}' },
          }],
        },
      }],
      usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');

  await writeFile(join(globalDir, ' .env'.trim()), 'BUNDLE_KEY=ok-secret\n', 'utf8');
  await writeFile(join(globalDir, 'models', 'solo.json'), JSON.stringify({
    name: 'Solo Fast',
    models: {
      only: { model: 'solo-model', baseUrl: `http://127.0.0.1:${addr.port}/v1`, apiKeyEnv: 'BUNDLE_KEY', stream: false },
    },
  }), 'utf8');

  const env = { ...process.env, CLAWMINIONS_DIR: globalDir };
  delete env.BUNDLE_KEY;
  const child = spawn(process.execPath, [resolve('dist/bundle/clawminions.mjs'), '--model', 'solo', '--workspace', workspace, '--plain', 'Ship bundle'], {
    cwd: workspace,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  child.stdout.on('data', d => out += d);
  child.stderr.on('data', d => err += d);
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `stdout=${out}\nstderr=${err}`);
  assert.match(out, /Standalone bundle delivered!/);
});

test('LineEditor preserves multi-line pastes via folded placeholders, navigates input history, completes @file, and Markdown styles blocks', () => {
  const parser = new KeyParser();
  const editor = new LineEditor();

  // Multi-line bracketed paste folds visually into [paste #1 +5 lines] and restores exact newlines on submitValue()
  const multiLine = 'Step 1: Read API\nStep 2: Write tests\nStep 3: Implement\nStep 4: Lint\nStep 5: Deliver';
  for (const ev of parser.feed(`\x1b[200~${multiLine}\x1b[201~`)) {
    editor.handle(ev);
  }
  assert.match(editor.value, /^\[paste #1 \+5 lines\]$/);
  assert.equal(editor.submitValue(), multiLine);
  editor.recordHistory(editor.submitValue());
  editor.clear();
  editor.insertText('draft'.repeat(100), true);
  assert.ok(editor.historyPrev());
  assert.equal(editor.submitValue(), multiLine);
  assert.ok(editor.historyNext());
  assert.equal(editor.submitValue(), 'draft'.repeat(100));
  editor.clear();
  editor.set('abc'.repeat(1000) + '👩‍💻中文');
  assert.equal(editor.visibleBeforeCursor(7), '…👩‍💻中文');
  assert.equal(editor.visibleBeforeCursor(6), '…中文');
  assert.equal(editor.visibleBeforeCursor(1), '…');
  editor.clear();

  editor.recordHistory('first task');
  editor.recordHistory('second task');
  editor.clear();
  assert.equal(editor.historyPrev(), true);
  assert.equal(editor.value, 'second task');
  assert.equal(editor.historyPrev(), true);
  assert.equal(editor.value, 'first task');
  assert.equal(editor.historyNext(), true);
  assert.equal(editor.value, 'second task');

  editor.set('Inspect @src/cl');
  editor.completeAtToken('@src/cli/index.ts ');
  assert.equal(editor.value, 'Inspect @src/cli/index.ts ');

  // Markdown renderer handles headings, lists, and fenced code blocks cleanly
  const skin = resolveSkin({}, { NO_COLOR: '1' });
  const st = createStyler(skin, { NO_COLOR: '1' });
  const mdLines = renderMarkdownLines('# Summary\n\n- Fixed `config.ts`\n\n```ts\nconst ok = true;\n```', 60, st).map(stripAnsi);
  assert.ok(mdLines.some(l => l.includes('Summary')));
  assert.ok(mdLines.some(l => l.includes('• Fixed `config.ts`')));
  assert.ok(mdLines.some(l => l.includes('│ const ok = true;')));
});

test('profile and single-file config inherit top-level apiKey/baseUrl/protocol/headers cleanly while allowing per-alias overrides and empty-apiKey env fallback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'claw-profile-defaults-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. Model profile with top-level global defaults (model, apiKey, baseUrl, protocol, headers, requestOptions, sizing, pricing)
  const profile = parseModelProfileObject('deepseek', {
    name: 'DeepSeek Plaintext',
    baseUrl: 'https://api.deepseek.com/v1',
    protocol: 'openai-chat',
    apiKey: 'sk-top-secret',
    model: 'deepseek-chat',
    contextWindowTokens: 128_000,
    maxTokens: 16_384,
    stream: true,
    thinkingLevel: 'low',
    headers: { 'X-Shared': '1', 'X-Override': 'base' },
    requestOptions: { temperature: 0.2, top_p: 0.9 },
    inputCostPerMillion: 0.5,
    outputCostPerMillion: 1.5,
    defaultModel: 'planner',
    models: {
      planner: { model: 'deepseek-reasoner', thinkingLevel: 'high' },
      // Local alias omits model/baseUrl/apiKey/protocol -> inherits all global defaults cleanly
      worker: { maxTokens: 8_192, headers: { 'X-Override': 'worker', 'X-Local': 'yes' }, requestOptions: { temperature: 0.7 } },
      // Per-alias provider & credential override (different protocol/url/key) must NOT be shadowed by parent apiKey
      altEnv: { protocol: 'anthropic-messages', model: 'claude-sonnet-4-5', baseUrl: 'https://api.anthropic.com/v1', apiKeyEnv: 'ALT_KEY_ENV' },
    },
  }, join(dir, 'deepseek.json'), 'global', { ALT_KEY_ENV: 'sk-from-env' });

  assert.equal(profile.ready, true);
  assert.equal(profile.models.planner?.model, 'deepseek-reasoner');
  assert.equal(profile.models.planner?.thinkingLevel, 'high');
  assert.equal(profile.models.planner?.apiKey, 'sk-top-secret');
  assert.equal(profile.models.planner?.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(profile.models.planner?.protocol, 'openai-chat');
  assert.equal(profile.models.planner?.contextWindowTokens, 128_000);
  assert.equal(profile.models.planner?.maxTokens, 16_384);
  assert.equal(profile.models.planner?.stream, true);
  assert.equal(profile.models.planner?.inputCostPerMillion, 0.5);
  assert.equal(profile.models.worker?.model, 'deepseek-chat', 'worker inherits global model when omitted locally');
  assert.equal(profile.models.worker?.thinkingLevel, 'low', 'worker inherits global thinkingLevel');
  assert.equal(profile.models.worker?.maxTokens, 8_192, 'per-alias maxTokens overrides top-level default');
  assert.deepEqual(profile.models.planner?.headers, { 'X-Shared': '1', 'X-Override': 'base' });
  assert.deepEqual(profile.models.worker?.headers, { 'X-Shared': '1', 'X-Override': 'worker', 'X-Local': 'yes' });
  assert.deepEqual(profile.models.worker?.requestOptions, { temperature: 0.7, top_p: 0.9 });
  assert.equal(profile.models.altEnv?.protocol, 'anthropic-messages');
  assert.equal(profile.models.altEnv?.apiKey, undefined, 'explicit alias apiKeyEnv must not inherit parent apiKey');
  assert.equal(profile.models.altEnv?.apiKeyEnv, 'ALT_KEY_ENV');
  assert.equal(profile.models.altEnv?.baseUrl, 'https://api.anthropic.com/v1');

  // 1b. Fresh first-run scaffold generates Linux-style commented example.json (JSONC) with direct apiKey + global/local inheritance, and discovers *.jsonc
  const freshHome = join(dir, 'fresh-home');
  await ensureClawHomeScaffold(freshHome);
  const exampleText = await readFile(join(freshHome, 'models', 'example.json'), 'utf8');
  assert.match(exampleText, /\/\/.*请求协议格式/, 'first-run example.json includes Chinese comments');
  assert.match(exampleText, /\/\/.*Request protocol/, 'first-run example.json includes English comments');
  const exampleRaw = parseJsonc(exampleText) as Record<string, unknown>;
  assert.equal(exampleRaw.protocol, 'openai-chat');
  assert.equal(exampleRaw.apiKey, '');
  assert.equal(exampleRaw.apiKeyEnv, undefined, 'first-run example.json should use apiKey directly without apiKeyEnv');
  assert.equal(exampleRaw.model, 'gpt-4.1-mini');
  assert.equal(exampleRaw.contextWindowTokens, 128_000);
  assert.equal(exampleRaw.maxTokens, 16_384);
  const parsedExample = parseModelProfileObject('example', exampleRaw, join(freshHome, 'models', 'example.json'), 'global', {});
  assert.equal(parsedExample.ready, true);
  assert.equal(parsedExample.models.planner?.model, 'gpt-4.1');
  assert.equal(parsedExample.models.worker?.model, 'gpt-4.1-mini', 'worker inherits top-level default model');
  assert.equal(parsedExample.models.worker?.maxTokens, 8_192);

  // Write a .jsonc profile with block comments, trailing commas, and custom headers
  await writeFile(join(freshHome, 'models', 'multi.jsonc'), `{
    /* multi-provider profile with comments & trailing commas */
    "baseUrl": "https://api.example.com/v1", // URL with // inside string must survive
    "apiKey": "sk-global",
    "model": "default-m",
    "headers": { "X-App": "ClawMinions", },
    "defaultModel": "a",
    "models": {
      "a": {}, // inherits everything from top-level
      "b": { "model": "override-m", "headers": { "X-Role": "b", }, },
    },
  }\n`, 'utf8');
  const discovered = await loadClawEnvironment({ workspace: dir, globalDir: freshHome, scaffold: false, env: {} });
  const multiProf = discovered.profiles.find(p => p.id === 'multi');
  assert.ok(multiProf, 'models/*.jsonc profile must be discovered');
  assert.equal(multiProf.models.a?.model, 'default-m');
  assert.equal(multiProf.models.a?.baseUrl, 'https://api.example.com/v1');
  assert.deepEqual(multiProf.models.b?.headers, { 'X-App': 'ClawMinions', 'X-Role': 'b' });

  // 2. Single-file loadConfig supports JSONC + custom headers sent over HTTP + empty apiKey:"" env fallback
  let seenAuthHeader = '';
  let seenCustomHeaders: Record<string, string | string[] | undefined> = {};
  const server = createServer(async (req, res) => {
    seenAuthHeader = String(req.headers.authorization ?? '');
    seenCustomHeaders = { 'x-global': req.headers['x-global'], 'x-local': req.headers['x-local'], 'x-override': req.headers['x-override'] };
    for await (const _ of req) { /* drain */ }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address() as { port: number };

  const cfgPath = join(dir, 'claw.json');
  const envVar = `CLAW_EMPTY_KEY_FALLBACK_${process.pid}`;
  process.env[envVar] = 'sk-env-fallback-token';
  t.after(() => { delete process.env[envVar]; });
  await writeFile(cfgPath, `{
    // JSONC config file with global headers & local override
    "defaultModel": "fast",
    "baseUrl": "http://127.0.0.1:${port}/v1",
    "protocol": "openai-chat",
    "apiKey": "",
    "apiKeyEnv": "${envVar}",
    "headers": { "X-Global": "g1", "X-Override": "from-global", },
    "models": {
      "fast": { "model": "demo", "stream": false, "headers": { "X-Local": "l1", "X-Override": "from-local", }, },
    },
  }\n`, 'utf8');
  const loaded = await loadConfig(cfgPath);
  assert.equal(loaded.models.fast?.baseUrl, `http://127.0.0.1:${port}/v1`);
  const adapter = new OpenAIAdapter(loaded.models);
  assert.deepEqual(adapter.preflight(), []);
  await adapter.complete({ model: 'fast', messages: [{ role: 'user', content: 'hi' }], capabilities: [] });
  assert.equal(seenAuthHeader, 'Bearer sk-env-fallback-token', 'empty string apiKey must fall back to apiKeyEnv');
  assert.deepEqual(seenCustomHeaders, { 'x-global': 'g1', 'x-local': 'l1', 'x-override': 'from-local' });

  // 3. Invalid top-level default URL is rejected
  await assert.rejects(
    async () => parseModelProfileObject('bad', {
      baseUrl: 'ftp://invalid.example.com',
      defaultModel: 'm',
      models: { m: { model: 'x' } },
    }, join(dir, 'bad.json'), 'global', {}),
    /HTTP\(S\)/,
  );
});

test('legacy .claw runtime data migrates into unified .clawminions directory and old runs prune safely', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-migrate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'ws');
  const legacyRun = join(workspace, '.claw', 'runs', 'run-legacy');
  await mkdir(legacyRun, { recursive: true });
  await mkdir(join(workspace, '.claw', 'snapshots', 'snapshot-old'), { recursive: true });
  await writeFile(join(legacyRun, 'state.json'), JSON.stringify({ runId: 'run-legacy', status: 'completed', goal: 'legacy goal' }), 'utf8');
  await writeFile(join(legacyRun, 'events.jsonl'), `${JSON.stringify({ runId: 'run-legacy', type: 'runtime.start', timestamp: new Date().toISOString() })}\n`, 'utf8');
  await writeFile(join(legacyRun, 'summary.json'), JSON.stringify({ runId: 'run-legacy', usage: { totalTokens: 7 } }), 'utf8');
  await writeFile(join(workspace, '.claw', 'latest.json'), JSON.stringify({
    runId: 'run-legacy',
    directory: legacyRun,
  }), 'utf8');
  await writeFile(join(workspace, '.claw', 'ui.json'), JSON.stringify({ theme: 'legacy' }), 'utf8');
  // Pre-existing unified ui.json wins while the legacy conflict is preserved under .legacy/.
  await mkdir(join(workspace, '.clawminions'), { recursive: true });
  await writeFile(join(workspace, '.clawminions', 'ui.json'), JSON.stringify({ theme: 'current' }), 'utf8');

  assert.equal(await migrateLegacyWorkspaceState(workspace), true);
  assert.equal(await migrateLegacyWorkspaceState(workspace), false, 'migration is idempotent');
  assert.equal(existsSync(join(workspace, '.claw')), false);
  assert.ok(existsSync(join(workspace, '.clawminions', 'runs', 'run-legacy', 'state.json')));
  assert.ok(existsSync(join(workspace, '.clawminions', 'snapshots', 'snapshot-old')));
  assert.equal(JSON.parse(await readFile(join(workspace, '.clawminions', 'ui.json'), 'utf8')).theme, 'current');
  assert.equal(JSON.parse(await readFile(join(workspace, '.clawminions', '.legacy', 'ui.json'), 'utf8')).theme, 'legacy');
  const latest = JSON.parse(await readFile(join(workspace, '.clawminions', 'latest.json'), 'utf8'));
  assert.equal(latest.directory, join(workspace, '.clawminions', 'runs', 'run-legacy'));
  const recent = await listRecentRuns(workspace);
  assert.equal(recent[0]?.runId, 'run-legacy');
  assert.equal(recent[0]?.directory, join(workspace, '.clawminions', 'runs', 'run-legacy'));

  for (const name of ['run-1', 'run-2', 'run-3']) {
    await mkdir(join(workspace, '.clawminions', 'runs', name), { recursive: true });
  }
  const removed = await pruneOldRuns(workspace, { maxRuns: 2, keepDirectories: [join(workspace, '.clawminions', 'runs', 'run-1')] });
  assert.deepEqual(removed.sort(), ['run-2']);
  assert.ok(existsSync(join(workspace, '.clawminions', 'runs', 'run-legacy')));
  assert.ok(existsSync(join(workspace, '.clawminions', 'runs', 'run-3')));
  assert.ok(existsSync(join(workspace, '.clawminions', 'runs', 'run-1')));
});

test('dual-layer AGENTS.md defaults to empty and merges global + project + workspace instructions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'claw-agents-md-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const globalDir = join(root, 'home');
  const workspace = join(root, 'ws');
  await mkdir(workspace, { recursive: true });

  // 1. Scaffold creates empty global AGENTS.md and leaves agentsInstructions undefined.
  await ensureClawHomeScaffold(globalDir);
  assert.equal(await readFile(join(globalDir, 'AGENTS.md'), 'utf8'), '');
  const emptyEnv = await loadClawEnvironment({ workspace, globalDir, scaffold: false, env: {} });
  assert.equal(emptyEnv.agentsInstructions, undefined);
  assert.deepEqual(emptyEnv.agentsSources, []);

  // 2. Whitespace-only files remain empty.
  await writeFile(join(globalDir, 'AGENTS.md'), '  \n\t\n', 'utf8');
  await mkdir(join(workspace, '.clawminions'), { recursive: true });
  await writeFile(join(workspace, '.clawminions', 'AGENTS.md'), '\n', 'utf8');
  const blankEnv = await loadClawEnvironment({ workspace, globalDir, scaffold: false, env: {} });
  assert.equal(blankEnv.agentsInstructions, undefined);
  assert.deepEqual(blankEnv.agentsSources, []);

  // 3. Non-empty global, project (.clawminions), and workspace root AGENTS.md merge in order.
  await writeFile(join(globalDir, 'AGENTS.md'), 'Global rule: keep responses concise.', 'utf8');
  await writeFile(join(workspace, '.clawminions', 'AGENTS.md'), 'Project rule: run npm run check.', 'utf8');
  await writeFile(join(workspace, 'AGENTS.md'), 'Workspace rule: never edit dist/.', 'utf8');
  const loaded = await loadClawEnvironment({ workspace, globalDir, scaffold: false, env: {} });
  assert.deepEqual(loaded.agentsSources.map(s => s.scope), ['global', 'project', 'workspace']);
  assert.ok(loaded.agentsInstructions);
  const gIdx = loaded.agentsInstructions.indexOf('Global rule: keep responses concise.');
  const pIdx = loaded.agentsInstructions.indexOf('Project rule: run npm run check.');
  const wIdx = loaded.agentsInstructions.indexOf('Workspace rule: never edit dist/.');
  assert.ok(gIdx >= 0 && pIdx > gIdx && wIdx > pIdx);

  // 4. Deduplicate when globalDir === projectDir.
  const sameRoot = join(workspace, '.clawminions');
  const deduped = await loadClawEnvironment({ workspace, globalDir: sameRoot, scaffold: false, env: {} });
  assert.deepEqual(deduped.agentsSources.map(s => s.scope), ['global', 'workspace']);
});
