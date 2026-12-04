#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { Runtime } from '../core/runtime/index.js';
import { LlmRunner } from '../runners/llm-loop/index.js';
import { OpenAIAdapter } from '../adapters/llm/index.js';
import { FileTelemetry } from '../adapters/telemetry/index.js';
import { createSnapshotAdapter } from '../adapters/snapshot/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../capabilities/workspace/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../capabilities/org/index.js';
import type { JsonObject, ModelConfig } from '../core/types/index.js';
import { loadConfig } from './config.js';
import { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';

/** Build concise per-alias routing hints from optional model descriptions and relative prices. */
export function buildModelHints(models: Record<string, ModelConfig>): Record<string, string> | undefined {
  const priced = Object.entries(models)
    .map(([alias, cfg]) => ({ alias, total: (cfg.inputCostPerMillion ?? 0) + (cfg.outputCostPerMillion ?? 0) }))
    .filter(entry => entry.total > 0);
  const minCost = priced.length >= 2 ? Math.min(...priced.map(entry => entry.total)) : 0;
  const hints: Record<string, string> = {};
  for (const [alias, cfg] of Object.entries(models)) {
    const parts: string[] = [];
    if (cfg.description?.trim()) parts.push(cfg.description.trim());
    if (cfg.thinkingLevel?.trim()) parts.push(`thinking=${cfg.thinkingLevel.trim()}`);
    if (cfg.thinkingLevels?.length) parts.push(`levels=[${cfg.thinkingLevels.join('|')}]`);
    const inCost = cfg.inputCostPerMillion ?? 0;
    const outCost = cfg.outputCostPerMillion ?? 0;
    const total = inCost + outCost;
    if (minCost > 0 && total > 0) {
      const ratio = total / minCost;
      parts.push(`~${ratio >= 10 ? Math.round(ratio) : Number(ratio.toFixed(1))}x cost`);
    } else if (total > 0) {
      parts.push(`$${inCost}/$${outCost} per 1M`);
    }
    if (parts.length) hints[alias] = parts.join('; ');
  }
  return Object.keys(hints).length ? hints : undefined;
}

const help = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [--config path] [--workspace path] [--snapshot noop|git-shadow] [--max-tokens N] [--log path] [--verbose] "goal"
       clawminions resume <runDir|state.json|latest> [--config path] [--workspace path] [--max-tokens N] [--log path] [--verbose] ["answer or follow-up"]
       clawminions trace [runDir|latest] [--workspace path] [--html report.html]
       npm start -- --config claw.config.local.json "goal"

Options:
  --config path      JSON config (default: claw.config.local.json)
  --workspace path   Shared artifact directory (default: current directory)
  --snapshot mode    Workspace rollback mode (default: config or noop)
  --max-tokens N     Override limits.maxTokens for this run (recomputes default 80% warnTokens)
  --thinking-level S  Override the provider-defined thinking level for this run
  --thinking-field S  Override the request field receiving --thinking-level (default: reasoning_effort)
  --log path         Also write human-readable event log to path (always written to .claw/runs/<runId>/run.log)
  --html path        (trace) Write self-contained HTML swimlane report to path
  --verbose          Mirror event log to stderr in real time (default: quiet terminal, log to file only)
  --help             Print this help without accessing models

Copy claw.config.example.json to claw.config.local.json, select model aliases,
and set the referenced API key environment variables (checked for every alias
before the run starts). Each run writes .claw/runs/<runId>/ (including run.log)
and .claw/latest.json.
Model output and shell commands are not a sandbox; use a suitable host environment.
`;

export async function main(args = process.argv.slice(2)): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) { stdout.write(help); return 0; }
  const mode = args[0] === 'trace' ? 'trace' : args[0] === 'resume' ? 'resume' : 'run';
  const rawArgs = mode === 'run' ? args : args.slice(1);
  let configPath = 'claw.config.local.json';
  let workspace = process.cwd();
  let snapshotMode: 'noop' | 'git-shadow' | undefined;
  let maxTokensOverride: number | undefined;
  let thinkingLevelOverride: string | undefined;
  let thinkingFieldOverride: string | undefined;
  let logPathOverride: string | undefined;
  let htmlPath: string | undefined;
  let verbose = false;
  const positional: string[] = [];
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index]!;
    if (arg === '--verbose') { verbose = true; continue; }
    if (['--config', '--workspace', '--snapshot', '--max-tokens', '--thinking-level', '--thinking-field', '--log', '--html'].includes(arg)) {
      const value = rawArgs[++index];
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      if (arg === '--config') configPath = value;
      if (arg === '--workspace') workspace = resolve(value);
      if (arg === '--snapshot') { if (value !== 'noop' && value !== 'git-shadow') throw new Error('--snapshot must be noop or git-shadow'); snapshotMode = value; }
      if (arg === '--log') logPathOverride = resolve(value);
      if (arg === '--html') htmlPath = resolve(value);
      if (arg === '--max-tokens') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--max-tokens must be a positive integer');
        maxTokensOverride = parsed;
      }
      if (arg === '--thinking-level') {
        if (!value.trim()) throw new Error('--thinking-level must be a nonempty string');
        thinkingLevelOverride = value;
      }
      if (arg === '--thinking-field') {
        if (!value.trim()) throw new Error('--thinking-field must be a nonempty string');
        thinkingFieldOverride = value;
      }
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    positional.push(arg);
  }
  if (mode === 'trace') {
    const runDir = await resolveRunDirectory(positional[0], workspace);
    const report = await analyzeRun(runDir);
    stdout.write(renderTraceText(report));
    if (htmlPath) {
      await writeFile(htmlPath, renderTraceHtml(report), 'utf8');
      stdout.write(`HTML report written to: ${htmlPath}\n`);
    }
    return 0;
  }
  const resumeTarget = mode === 'resume' ? positional[0] : undefined;
  const goal = (mode === 'resume' ? positional.slice(1) : positional).join(' ').trim();
  if (mode === 'run' && !goal) { stdout.write(help); return 1; }
  if (mode === 'resume' && !resumeTarget) throw new Error('resume requires a run directory, state.json path, or "latest"');
  const config = await loadConfig(configPath);
  const modelConfigs = Object.fromEntries(Object.entries(config.models).map(([alias, model]) => [alias, {
    ...model,
    ...(thinkingLevelOverride === undefined ? {} : { thinkingLevel: thinkingLevelOverride }),
    ...(thinkingFieldOverride === undefined ? {} : { thinkingField: thinkingFieldOverride }),
  }]));
  const adapter = new OpenAIAdapter(modelConfigs, {
    maxRetries: config.maxRetries, retryBaseDelayMs: config.retryBaseDelayMs,
    maxRetryDelayMs: config.maxRetryDelayMs, requestTimeoutMs: config.requestTimeoutMs,
  });
  // Fail before creating run files or reaching any model: a child may pick any configured alias.
  const problems = adapter.preflight();
  if (problems.length) throw new Error(`Model configuration check failed:\n  - ${problems.join('\n  - ')}`);
  const snapshot = snapshotMode ?? config.snapshot ?? 'noop';
  let hydratedState: JsonObject | undefined;
  let resumedFromRunId: string | undefined;
  if (mode === 'resume') {
    const candidate = resumeTarget && resumeTarget !== 'latest' ? resolve(resumeTarget) : undefined;
    const isFile = candidate ? (await stat(candidate).catch(() => null))?.isFile() === true : false;
    const stateFile = isFile ? candidate! : join(await resolveRunDirectory(resumeTarget, workspace), 'state.json');
    hydratedState = JSON.parse(await readFile(stateFile, 'utf8')) as JsonObject;
    resumedFromRunId = typeof hydratedState.runId === 'string' ? hydratedState.runId : stateFile;
  }
  // One directory per run: events never mix across runs and earlier state/summary are kept.
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
  const clawDirectory = join(workspace, '.claw');
  const stateDirectory = join(clawDirectory, 'runs', runId);
  const runLogPath = join(stateDirectory, 'run.log');
  if (logPathOverride) mkdirSync(dirname(logPathOverride), { recursive: true });
  const formatEventLine = (event: { timestamp?: string; type: string; minionId?: string; durationMs?: number; usage?: { totalTokens: number; cachedInputTokens?: number }; data?: Record<string, unknown> }): string => {
    const actor = event.minionId ? ` ${event.minionId}` : '';
    if (event.type === 'model.complete') {
      const step = event.data?.step !== undefined ? ` step=${event.data.step}` : '';
      const tokens = event.usage ? ` tokens=${event.usage.totalTokens}` : '';
      const cached = event.usage?.cachedInputTokens ? ` cached=${event.usage.cachedInputTokens}` : '';
      const sec = event.durationMs !== undefined ? ` (${(event.durationMs / 1000).toFixed(1)}s)` : '';
      return `[${event.type}]${actor}${step}${tokens}${cached}${sec}\n`;
    }
    if (event.type === 'tool.complete') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}\n`;
    if (event.type === 'tool.error') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}: ${String(event.data?.error ?? '').slice(0, 160)}\n`;
    if (event.type === 'user.question') return `[${event.type}]${actor} ${String(event.data?.question ?? '').replace(/\s+/g, ' ').slice(0, 160)}\n`;
    return `[${event.type}]${actor}\n`;
  };
  const logObserver = (event: { timestamp?: string; type: string; minionId?: string; durationMs?: number; usage?: { totalTokens: number; cachedInputTokens?: number }; data?: Record<string, unknown> }): void => {
    const body = formatEventLine(event);
    const stamped = `${event.timestamp ?? new Date().toISOString()} ${body}`;
    appendFileSync(runLogPath, stamped, 'utf8');
    if (logPathOverride && logPathOverride !== runLogPath) appendFileSync(logPathOverride, stamped, 'utf8');
    if (verbose) stderr.write(body);
  };
  const telemetry = new FileTelemetry(stateDirectory, modelConfigs, logObserver, { runId });
  await writeFile(join(clawDirectory, 'latest.json'), `${JSON.stringify({ runId, directory: stateDirectory }, null, 2)}\n`, 'utf8');
  const workspaceTracker = new WorkspaceTracker();
  if (hydratedState?.touchedByMinion) workspaceTracker.hydrateTouched(hydratedState.touchedByMinion);
  const baseCapabilities = [
    ...createWorkspaceCapabilities({ maxOutputChars: config.maxOutputChars, commandTimeoutMs: config.commandTimeoutMs, tracker: workspaceTracker }),
    // noop snapshots cannot roll anything back, so their three tools are not offered at all.
    ...createOrgCapabilities(snapshot === 'noop' ? undefined : createSnapshotAdapter(workspace, snapshot), { tracker: workspaceTracker }),
  ];
  const capabilities = baseCapabilities.some(c => Boolean(c.bundle))
    ? [...baseCapabilities, createDiscoveryCapability()]
    : baseCapabilities;
  const limits = maxTokensOverride !== undefined
    ? { ...config.limits, maxTokens: maxTokensOverride, warnTokens: Math.floor(maxTokensOverride * 0.8) }
    : config.limits;
  const modelHints = buildModelHints(modelConfigs);
  const runtimeOptions = {
    workspace,
    runner: new LlmRunner(adapter, { maxSteps: config.maxSteps, maxStalledSteps: config.maxStalledSteps }),
    capabilities,
    telemetry,
    limits,
    validModels: Object.keys(config.models),
    ...(modelHints ? { modelHints } : {}),
    touchedFiles: (id: string) => workspaceTracker.touchedFiles(id),
    persistState: (state: JsonObject) => telemetry.persistState(state),
  };
  const runtime = hydratedState ? Runtime.hydrate(hydratedState, runtimeOptions) : new Runtime(runtimeOptions);
  const stop = () => runtime.stop('Interrupted by user');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  let reader: ReturnType<typeof createInterface> | undefined;
  let finalStatus = 'stopped';
  try {
    let result;
    if (hydratedState) {
      let resumeInput = goal || undefined;
      if (!resumeInput && hydratedState.status === 'waiting' && stdin.isTTY) {
        stdout.write(`\n${typeof hydratedState.question === 'string' ? hydratedState.question : 'The team needs your input.'}\n`);
        reader ??= createInterface({ input: stdin, output: stdout });
        resumeInput = await reader.question('> ');
      }
      result = await runtime.continueRun(resumeInput, {
        ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
        resumedFrom: resumedFromRunId,
      });
    } else {
      const promptPath = config.promptFile ? resolve(config.promptFile) : fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
      const instructions = await readFile(promptPath, 'utf8');
      await runtime.start({ name: 'initial', instructions, model: config.defaultModel, capabilities: capabilities.map(({ name }) => ({ name, delegable: true })), initialMessage: goal });
      result = await runtime.run();
    }
    while (result.status === 'waiting') {
      stdout.write(`\n${result.question ?? 'The team needs your input.'}\n`);
      if (!stdin.isTTY) {
        finalStatus = 'waiting';
        stderr.write(`Waiting for user input; resume with: clawminions resume "${stateDirectory}" "<answer>"\n`);
        return 2;
      }
      reader ??= createInterface({ input: stdin, output: stdout });
      const answer = await reader.question('> ');
      result = await runtime.resume(answer);
    }
    finalStatus = result.status;
    stdout.write(`\n${result.output ?? result.reason ?? result.status}\n`);
    return result.status === 'completed' ? 0 : 2;
  } finally {
    reader?.close();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    const summary = telemetry.finish();
    const cached = summary.usage.cachedInputTokens ? ` (cached ${summary.usage.cachedInputTokens.toLocaleString('en-US')})` : '';
    const minionsCount = runtime.list().length;
    const sec = (summary.elapsedMs / 1000).toFixed(1);
  const thinkingSummary = Object.values(modelConfigs).some(model => model.thinkingLevel !== undefined)
      ? ` | thinking=${Object.values(modelConfigs).find(model => model.thinkingLevel !== undefined)?.thinkingLevel}`
      : '';
    stdout.write(
      `\nSummary: ${finalStatus} | ${sec}s | ${summary.modelRequests} reqs | ${summary.toolCalls} tools | ${summary.usage.totalTokens.toLocaleString('en-US')} tokens${cached}${thinkingSummary} | ${minionsCount} minion${minionsCount === 1 ? '' : 's'}\n`
      + `Log: ${logPathOverride ?? runLogPath}\n`
      + `State: ${stateDirectory}\n`,
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
