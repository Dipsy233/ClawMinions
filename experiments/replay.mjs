// Only use trusted local fixtures: verify.mjs runs the generated project's tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { Runtime, FileTelemetry, LlmRunner, WorkspaceTracker, createWorkspaceCapabilities, createOrgCapabilities } from '../dist/index.js';
import { buildProtocolRequestBody, buildWireMaps } from '../dist/adapters/llm/protocols.js';

const json = async path => JSON.parse(await readFile(path, 'utf8'));
async function files(root, prefix = '') {
  const paths = [];
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    if (item.name === '.git' || item.name === '.claw') continue;
    const path = join(prefix, item.name);
    if (item.isDirectory()) paths.push(...await files(root, path));
    else {
      assert.ok(item.isFile(), `unsupported file type: ${path}`);
      paths.push(path);
    }
  }
  return paths.sort();
}

async function replay(run) {
  const root = resolve(run, '../..');
  const baseline = join(root, 'sandbox');
  const stats = await json(join(run, 'stats.json'));
  const archive = join(run, 'artifacts/claw');
  const state = await json(join(archive, 'state.json'));
  const verifier = join(root, 'spec/verify.mjs');
  const verifierSha = createHash('sha256').update(await readFile(verifier)).digest('hex');
  const git = (...args) => execFileSync('git', args, { cwd: baseline, encoding: 'utf8' }).trim();
  assert.equal(git('rev-parse', 'HEAD'), stats.sandbox_baseline_sha, 'sandbox revision mismatch');
  assert.equal(git('status', '--porcelain'), '', 'dirty sandbox');
  assert.equal(state.status, 'completed');
  assert.equal(state.minions.length, 1, 'only single-actor histories supported');
  const [actor] = state.minions;
  const history = actor.history;
  assert.equal(history[0]?.role, 'user', 'missing initial goal');
  const steps = history.filter(m => m.role === 'assistant');
  // Reuse recorded accounting for budget and context checks. These are not new billable calls.
  const events = (await readFile(join(archive, 'events.jsonl'), 'utf8')).trim().split(/\r?\n/).map(line => JSON.parse(line));
  assert.ok(!events.some(e => e.type === 'model.error'), 'failed model requests cannot be replayed');
  const answers = events.filter(e => e.type === 'user.resume').map(e => e.data.answer);
  assert.equal(history.filter(m => m.role === 'user').length, 1 + answers.length, 'unsupported follow-up or mid-turn notice');
  const usage = events.filter(e => e.type === 'model.complete').map(e => e.usage);
  assert.equal(steps.length, usage.length, 'incomplete model history');
  assert.ok(usage.every(u => Number.isFinite(u?.inputTokens)), 'missing archived usage');
  const calls = steps.flatMap(m => m.toolCalls ?? []);
  assert.equal(new Set(calls.map(c => c.id)).size, calls.length, 'ambiguous tool IDs');
  const results = new Map(history.filter(m => m.role === 'tool').map(m => [m.toolCallId, m.content]));
  const workspace = await mkdtemp(join(tmpdir(), 'claw-replay-'));
  try {
    await files(baseline); // Reject symlinks before replaying writes in a copied directory.
    await cp(baseline, workspace, { recursive: true, filter: file => !['.git', '.claw'].includes(basename(file)) });
    const ledger = join(workspace, '.claw');
    const telemetry = new FileTelemetry(ledger, {}, undefined, { runId: 'offline-replay' });
    const tracker = new WorkspaceTracker();
    const tools = createWorkspaceCapabilities({ tracker });
    const shell = tools.find(t => t.name === 'workspace.shell');
    // Never run archived shell commands. Reproduce observational output only.
    const commands = calls.filter(c => c.name === 'workspace.shell');
    shell.execute = async args => {
      const call = commands.shift();
      assert.deepEqual(args, JSON.parse(call.arguments));
      return JSON.parse(results.get(call.id).split('\n')[0]);
    };
    const org = createOrgCapabilities(undefined, { tracker });
    const capabilities = [...tools, ...org.filter(t => t.name === 'org.complete' || t.name === 'org.ask_user')];
    const allowed = new Set(capabilities.map(c => c.name));
    assert.ok(calls.every(c => allowed.has(c.name)), 'unsupported tool');
    const { toWire } = buildWireMaps(allowed);
    let index = 0;
    let bytes = 0;
    const runner = new LlmRunner({ complete: async request => {
      const lastUser = request.messages.findLastIndex(m => m.role === 'user');
      const body = buildProtocolRequestBody('openai-chat', { model: 'replay' }, request, toWire, lastUser, true);
      const requestBytes = Buffer.byteLength(JSON.stringify(body));
      bytes += requestBytes;
      assert.ok(index < steps.length, 'unexpected additional model request');
      const step = index++;
      return { message: steps[step], usage: usage[step], requestBytes };
    } });
    const options = { workspace, runner, capabilities, telemetry,
      persistState: snapshot => telemetry.persistStateAsync(snapshot), limits: { ...state.limits, maxTurns: 1 + answers.length } };
    const runtime = new Runtime(options);
    await runtime.start({ name: actor.name, instructions: actor.instructions, model: 'replay', initialMessage: state.goal,
      capabilities: capabilities.map(({ name }) => ({ name, delegable: false })) });
    let result = await runtime.run();
    for (const answer of answers) {
      assert.equal(result.status, 'waiting', 'archived answer without a matching pause');
      const snapshot = await json(join(ledger, 'state.json'));
      result = await Runtime.hydrate(snapshot, options).continueRun(answer);
    }
    const summary = telemetry.finish();
    assert.equal(summary.errors, 0, 'replay had runtime or tool errors');
    assert.equal(result.status, 'completed');
    assert.equal(index, steps.length);
    assert.equal(summary.toolCalls, calls.length);
    assert.equal(summary.usage.totalTokens, state.usage.totalTokens, 'accounting differs from archive');
    assert.ok(result.output === state.output, 'delivery differs from archive');
    const manifest = await files(workspace);
    assert.deepEqual(manifest, await files(join(run, 'workspace')), 'workspace file list differs');
    for (const file of manifest) {
      const actual = await readFile(join(workspace, file));
      const expected = await readFile(join(run, 'workspace', file));
      assert.ok(actual.equals(expected), `artifact mismatch: ${file}`);
    }
    execFileSync(process.execPath, [verifier, workspace], {
      cwd: workspace, timeout: 60_000, env: { ...process.env, BLACKBOX_CLAW_DIR: ledger }, stdio: ['ignore', 'pipe', 'inherit'],
    });
    console.log(JSON.stringify({ case: stats.case_id, archive: stats.run_id, caseVersion: stats.case_version, digest: stats.case_digest,
      mode: 'offline-replay', clarifications: answers.length, steps: index, calls: calls.length,
      shellFixtures: calls.filter(c => c.name === shell.name).length,
      serializedChatBytes: bytes, archivedTokens: summary.usage.totalTokens, filesMatched: manifest.length,
      verifierSha, verifier: 'passed' }));
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

const runs = process.argv.slice(2);
if (!runs.length) throw new Error('Usage: node experiments/replay.mjs <trusted-case/results/run-NNN> ...');
for (const run of runs) await replay(resolve(run));
