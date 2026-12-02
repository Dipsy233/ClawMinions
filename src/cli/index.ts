#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { Runtime } from '../core/runtime/index.js';
import { LlmRunner } from '../runners/llm-loop/index.js';
import { OpenAIAdapter } from '../adapters/llm/index.js';
import { FileTelemetry } from '../adapters/telemetry/index.js';
import { createSnapshotAdapter } from '../adapters/snapshot/index.js';
import { createWorkspaceCapabilities } from '../capabilities/workspace/index.js';
import { createOrgCapabilities } from '../capabilities/org/index.js';
import { loadConfig } from './config.js';

const help = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [--config path] [--workspace path] [--snapshot noop|git-shadow] [--max-tokens N] [--verbose] "goal"
       npm start -- --config claw.config.local.json "goal"

Options:
  --config path      JSON config (default: claw.config.local.json)
  --workspace path   Shared artifact directory (default: current directory)
  --snapshot mode    Workspace rollback mode (default: config or noop)
  --max-tokens N     Override limits.maxTokens for this run (recomputes default 80% warnTokens)
  --verbose          Print minion/tool/model event names to stderr
  --help             Print this help without accessing models

Copy claw.config.example.json to claw.config.local.json, select model aliases,
and set the referenced API key environment variables (checked for every alias
before the run starts). Each run writes .claw/runs/<runId>/ and .claw/latest.json.
Model output and shell commands are not a sandbox; use a suitable host environment.
`;

export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { stdout.write(help); return 0; }
  let configPath = 'claw.config.local.json';
  let workspace = process.cwd();
  let snapshotMode: 'noop' | 'git-shadow' | undefined;
  let maxTokensOverride: number | undefined;
  let verbose = false;
  const goalParts: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--verbose') { verbose = true; continue; }
    if (['--config', '--workspace', '--snapshot', '--max-tokens'].includes(arg)) {
      const value = args[++index];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--config') configPath = value;
      if (arg === '--workspace') workspace = resolve(value);
      if (arg === '--snapshot') { if (value !== 'noop' && value !== 'git-shadow') throw new Error('--snapshot must be noop or git-shadow'); snapshotMode = value; }
      if (arg === '--max-tokens') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--max-tokens must be a positive integer');
        maxTokensOverride = parsed;
      }
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    goalParts.push(arg);
  }
  const goal = goalParts.join(' ').trim();
  if (!goal) { stdout.write(help); return 1; }
  const config = await loadConfig(configPath);
  const adapter = new OpenAIAdapter(config.models, {
    maxRetries: config.maxRetries, retryBaseDelayMs: config.retryBaseDelayMs,
    maxRetryDelayMs: config.maxRetryDelayMs, requestTimeoutMs: config.requestTimeoutMs,
  });
  // Fail before creating run files or reaching any model: a child may pick any configured alias.
  const problems = adapter.preflight();
  if (problems.length) throw new Error(`Model configuration check failed:\n  - ${problems.join('\n  - ')}`);
  const promptPath = config.promptFile ? resolve(config.promptFile) : fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
  const instructions = await readFile(promptPath, 'utf8');
  const snapshot = snapshotMode ?? config.snapshot ?? 'noop';
  // One directory per run: events never mix across runs and earlier state/summary are kept.
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const clawDirectory = join(workspace, '.claw');
  const stateDirectory = join(clawDirectory, 'runs', runId);
  const formatVerbose = (event: { type: string; minionId?: string; durationMs?: number; usage?: { totalTokens: number }; data?: Record<string, unknown> }): string => {
    const actor = event.minionId ? ` ${event.minionId}` : '';
    if (event.type === 'model.complete') {
      const step = event.data?.step !== undefined ? ` step=${event.data.step}` : '';
      const tokens = event.usage ? ` tokens=${event.usage.totalTokens}` : '';
      const sec = event.durationMs !== undefined ? ` (${(event.durationMs / 1000).toFixed(1)}s)` : '';
      return `[${event.type}]${actor}${step}${tokens}${sec}\n`;
    }
    if (event.type === 'tool.complete') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}\n`;
    if (event.type === 'tool.error') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}: ${String(event.data?.error ?? '').slice(0, 160)}\n`;
    return `[${event.type}]${actor}\n`;
  };
  const telemetry = new FileTelemetry(stateDirectory, config.models, verbose ? (event) => stderr.write(formatVerbose(event)) : undefined, { runId });
  await writeFile(join(clawDirectory, 'latest.json'), `${JSON.stringify({ runId, directory: stateDirectory }, null, 2)}\n`, 'utf8');
  const capabilities = [
    ...createWorkspaceCapabilities({ maxOutputChars: config.maxOutputChars, commandTimeoutMs: config.commandTimeoutMs }),
    // noop snapshots cannot roll anything back, so their three tools are not offered at all.
    ...createOrgCapabilities(snapshot === 'noop' ? undefined : createSnapshotAdapter(workspace, snapshot)),
  ];
  const limits = maxTokensOverride !== undefined
    ? { ...config.limits, maxTokens: maxTokensOverride, warnTokens: Math.floor(maxTokensOverride * 0.8) }
    : config.limits;
  const runtime = new Runtime({ workspace, runner: new LlmRunner(adapter, { maxSteps: config.maxSteps, maxStalledSteps: config.maxStalledSteps }), capabilities, telemetry, limits, validModels: Object.keys(config.models), persistState: (state) => telemetry.persistState(state) });
  const stop = () => runtime.stop('Interrupted by user');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let reader: ReturnType<typeof createInterface> | undefined;
  try {
    await runtime.start({ name: 'initial', instructions: `${instructions}\n\nConfigured model aliases: ${Object.keys(config.models).join(', ')}`, model: config.defaultModel, capabilities: capabilities.map(({ name }) => ({ name, delegable: true })), initialMessage: goal });
    let result = await runtime.run();
    while (result.status === 'waiting') {
      stdout.write(`\n${result.question ?? 'The team needs your input.'}\n`);
      if (!stdin.isTTY) { stderr.write('Interactive clarification requires a terminal; task is waiting, not completed.\n'); return 2; }
      reader ??= createInterface({ input: stdin, output: stdout });
      const answer = await reader.question('> ');
      result = await runtime.resume(answer);
    }
    stdout.write(`\n${result.output ?? result.reason ?? result.status}\n`);
    return result.status === 'completed' ? 0 : 2;
  } finally {
    reader?.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    const summary = telemetry.finish();
    stdout.write(`\nLedger: ${JSON.stringify(summary, null, 2)}\nState: ${stateDirectory}\n`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
