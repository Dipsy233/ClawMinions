#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';
import { Runtime } from '../core/runtime/index.js';
import { LlmRunner } from '../runners/llm-loop/index.js';
import { OpenAIAdapter } from '../adapters/llm/index.js';
import { FileTelemetry } from '../adapters/telemetry/index.js';
import { createSnapshotAdapter } from '../adapters/snapshot/index.js';
import { createWorkspaceCapabilities, WorkspaceTracker } from '../capabilities/workspace/index.js';
import { createDiscoveryCapability, createOrgCapabilities } from '../capabilities/org/index.js';
import { connectMcpCapabilities } from '../capabilities/mcp/index.js';
import {
  PluginRegistry, loadPluginModule,
  type ClawPlugin, type CliRuntimeBridge, type CliTuiHost,
} from '../host/index.js';
import type { JsonObject, ModelConfig, RuntimeEvent, RuntimeResult } from '../core/types/index.js';
import { loadConfig } from './config.js';
import { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';
import { launchCliTui, loadUserSkinConfig, watchRunTui, type CharsetMode } from '../tui/index.js';
import type { PanelId } from '../tui/ui/top-bar.js';

export interface MainOptions {
  /** Optional interactive TUI presentation host used when interactive TTY and !--plain && !--verbose. */
  tui?: CliTuiHost;
  /** Optional programmatic plugins applied alongside config.plugins and --plugin flags. */
  plugins?: ClawPlugin[];
  /** Optional TTY override for programmatic hosts or automated bridge tests (defaults to stdin.isTTY && stdout.isTTY). */
  isTTY?: boolean;
}

/** Load local .env if present without overriding variables already set in targetEnv. */
export async function loadDotEnvFile(envPath = resolve('.env'), targetEnv: NodeJS.ProcessEnv = process.env): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(envPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    throw error;
  }
  const parsed = parseEnv(raw);
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined && targetEnv[key] === undefined) {
      targetEnv[key] = value;
    }
  }
}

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

const VALUE_OPTIONS = new Set([
  '--config', '--workspace', '--snapshot', '--max-tokens', '--log', '--html', '--plugin',
  '--skin', '--avatar', '--speed', '--dump',
]);

const help = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [--config path] [--workspace path] [--snapshot noop|git-shadow] [--max-tokens N] [--skin reef|pink|yellow|green|path] [--avatar kaomoji|claw|minimal|none] [--dashboard] [--plugin path] [--log path] [--plain] [--verbose] [--] "goal"
       clawminions resume <runDir|state.json|latest> [--config path] [--workspace path] [--max-tokens N] [--skin reef|pink|yellow|green|path] [--dashboard] [--plain] [--verbose] [--] ["answer or follow-up"]
       clawminions watch [runDir|latest|mock] [--workspace path] [--skin reef|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode] [--speed N]
       clawminions trace [runDir|latest] [--workspace path] [--html report.html]
       npm start -- --config claw.config.local.json "goal"

Options (both "--opt value" and "--opt=value" are accepted; "--" ends option parsing):
  --config path      JSON config (default: claw.config.local.json)
  --workspace path   Shared artifact directory (default: current directory)
  --snapshot mode    Workspace rollback mode (default: config or noop)
  --max-tokens N     Override limits.maxTokens for this run (recomputes default 80% warnTokens)
  --skin theme|path  TUI theme ('reef' | 'pink' | 'yellow' | 'green') or custom JSON skin file (default: reef)
  --avatar preset    TUI avatar preset ('kaomoji' | 'claw' | 'minimal' | 'none'; default: kaomoji)
  --dashboard        Use the full-screen panel layout instead of the default inline conversation
                     (inside the inline layout, type /help for commands such as /crew, /style, /language)
  --ascii / --unicode Force TUI character set (auto-detected by default)
  --no-bell          Disable terminal bell on org.ask_user pause
  --plugin path      Load an extension plugin module (repeatable; also configurable via config.plugins)
  --log path         Also write human-readable event log to path (always written to .claw/runs/<runId>/run.log)
  --html path        (trace) Write self-contained HTML swimlane report to path
  --plain            Disable full-screen TUI even on interactive TTY (keep quiet CLI output)
  --verbose          Mirror event log to stderr in real time (default: quiet terminal, log to file only)
  --help             Print this help without accessing models

Copy claw.config.example.json to claw.config.local.json, select model aliases,
and set the referenced API key environment variables (or place them in .env;
checked for every alias before the run starts). Each run writes .claw/runs/<runId>/
(including run.log) and .claw/latest.json.
Model output and shell commands are not a sandbox; use a suitable host environment.
`;

export async function main(args = process.argv.slice(2), mainOptions: MainOptions = {}): Promise<number> {
  const preDashEnd = args.indexOf('--');
  const preDash = preDashEnd >= 0 ? args.slice(0, preDashEnd) : args;
  if (preDash.includes('--help') || preDash.includes('-h')) { stdout.write(help); return 0; }
  const mode = args[0] === 'trace'
    ? 'trace'
    : args[0] === 'watch'
      ? 'watch'
      : args[0] === 'resume'
        ? 'resume'
        : 'run';
  const rawArgs = mode === 'run' ? args : args.slice(1);
  let configPath = 'claw.config.local.json';
  let workspace = process.cwd();
  let snapshotMode: string | undefined;
  let maxTokensOverride: number | undefined;
  let logPathOverride: string | undefined;
  let htmlPath: string | undefined;
  let skinArg: string | undefined;
  let avatarOverride: string | undefined;
  let charsetOverride: CharsetMode | undefined;
  let noBell = false;
  let watchSpeed: number | undefined;
  let dumpPanel: PanelId | 'receipt' | 'inline' | undefined;
  let dashboard = false;
  let verbose = false;
  let plain = false;
  let optionsEnded = false;
  const cliPluginPaths: string[] = [];
  const positional: string[] = [];
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index]!;
    if (optionsEnded) { positional.push(arg); continue; }
    if (arg === '--') { optionsEnded = true; continue; }
    if (arg === '--verbose') { verbose = true; continue; }
    if (arg === '--plain') { plain = true; continue; }
    if (arg === '--ascii') { charsetOverride = 'ascii'; continue; }
    if (arg === '--unicode') { charsetOverride = 'unicode'; continue; }
    if (arg === '--no-bell') { noBell = true; continue; }
    if (arg === '--dashboard') { dashboard = true; continue; }
    if (arg.startsWith('--verbose=')) {
      const flag = arg.slice('--verbose='.length);
      if (flag === 'true' || flag === '1') { verbose = true; continue; }
      if (flag === 'false' || flag === '0') { verbose = false; continue; }
      throw new Error('--verbose accepts true or false');
    }
    if (arg.startsWith('--plain=')) {
      const flag = arg.slice('--plain='.length);
      if (flag === 'true' || flag === '1') { plain = true; continue; }
      if (flag === 'false' || flag === '0') { plain = false; continue; }
      throw new Error('--plain accepts true or false');
    }
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const optName = eq >= 0 ? arg.slice(0, eq) : arg;
    if (VALUE_OPTIONS.has(optName)) {
      let value: string | undefined;
      if (eq >= 0) {
        value = arg.slice(eq + 1);
        if (!value) throw new Error(`${optName} needs a value`);
      } else {
        value = rawArgs[++index];
        if (!value || value.startsWith('--')) throw new Error(`${optName} needs a value`);
      }
      if (optName === '--config') configPath = value;
      if (optName === '--workspace') workspace = resolve(value);
      if (optName === '--snapshot') snapshotMode = value.trim();
      if (optName === '--log') logPathOverride = resolve(value);
      if (optName === '--html') htmlPath = resolve(value);
      if (optName === '--plugin') cliPluginPaths.push(value);
      if (optName === '--skin') skinArg = value.trim();
      if (optName === '--avatar') avatarOverride = value.trim();
      if (optName === '--speed') watchSpeed = Math.max(0.1, Number(value) || 1);
      if (optName === '--dump') {
        if (!['chat', 'tree', 'stats', 'diff', 'receipt', 'inline'].includes(value)) {
          throw new Error('--dump must be inline, chat, tree, stats, diff, or receipt');
        }
        dumpPanel = value as PanelId | 'receipt' | 'inline';
      }
      if (optName === '--max-tokens') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('--max-tokens must be a positive integer');
        maxTokensOverride = parsed;
      }
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    positional.push(arg);
  }
  if (mode === 'watch') {
    await watchRunTui({
      target: positional[0],
      workspace,
      skinArg,
      avatarOverride,
      charsetOverride,
      noBell,
      speed: watchSpeed,
      dumpPanel,
      ...(dashboard ? { layout: 'dashboard' as const } : {}),
    });
    return 0;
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
  await loadDotEnvFile();
  const config = await loadConfig(configPath);
  const pluginRegistry = new PluginRegistry();
  try {
    for (const spec of [...(config.plugins ?? []), ...cliPluginPaths]) {
      const mod = await loadPluginModule(spec);
      await pluginRegistry.apply(mod, config, workspace);
    }
    for (const inlinePlugin of mainOptions.plugins ?? []) {
      await pluginRegistry.apply(inlinePlugin, config, workspace);
    }
    if (mainOptions.tui) pluginRegistry.tuiHost = mainOptions.tui;

    const snapshot = snapshotMode ?? config.snapshot ?? 'noop';
    if (snapshot !== 'noop' && snapshot !== 'git-shadow' && !pluginRegistry.snapshotModes.has(snapshot)) {
      throw new Error(`--snapshot must be noop, git-shadow, or a plugin-registered snapshot mode (got "${snapshot}")`);
    }

    const modelConfigs = config.models;
    const defaultAdapter = new OpenAIAdapter(modelConfigs, {
      maxRetries: config.maxRetries, retryBaseDelayMs: config.retryBaseDelayMs,
      maxRetryDelayMs: config.maxRetryDelayMs, requestTimeoutMs: config.requestTimeoutMs,
      streamIdleTimeoutMs: config.streamIdleTimeoutMs,
    });
    // Fail before creating run files or reaching any model: a child may pick any configured alias.
    if (!pluginRegistry.modelAdapterFactory) {
      const problems = defaultAdapter.preflight();
      if (problems.length) throw new Error(`Model configuration check failed:\n  - ${problems.join('\n  - ')}`);
    }
    const adapter = pluginRegistry.modelAdapterFactory
      ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
      : defaultAdapter;

    let hydratedState: JsonObject | undefined;
    let resumedFromRunId: string | undefined;
    if (mode === 'resume') {
      const candidate = resumeTarget && resumeTarget !== 'latest' ? resolve(resumeTarget) : undefined;
      const isFile = candidate ? (await stat(candidate).catch(() => null))?.isFile() === true : false;
      const stateFile = isFile ? candidate! : join(await resolveRunDirectory(resumeTarget, workspace), 'state.json');
      hydratedState = JSON.parse(await readFile(stateFile, 'utf8')) as JsonObject;
      resumedFromRunId = typeof hydratedState.runId === 'string' ? hydratedState.runId : stateFile;
    }
    const mcpSession = config.mcpServers && Object.keys(config.mcpServers).length
      ? await connectMcpCapabilities(config.mcpServers, { workspace })
      : undefined;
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

    const cliSkinOverrides = (skinArg || avatarOverride || charsetOverride || noBell || dashboard)
      ? await loadUserSkinConfig({ workspace, skinArg, avatarOverride, charsetOverride, noBell, ...(dashboard ? { layout: 'dashboard' as const } : {}) })
      : undefined;
    const activeTuiHost: CliTuiHost = mainOptions.tui
      ?? pluginRegistry.tuiHost
      ?? (bridge => launchCliTui(bridge, cliSkinOverrides));

    const isInteractive = mainOptions.isTTY ?? Boolean(stdin.isTTY && stdout.isTTY);
    const useTui = Boolean(isInteractive && !plain && !verbose);
    const tuiEventListeners = new Set<(event: RuntimeEvent & { runId?: string }) => void>();
    const tuiStateListeners = new Set<(state: Record<string, unknown>) => void>();
    const earlyTuiEvents: Array<RuntimeEvent & { runId?: string }> = [];
    let tuiEventSubscribed = false;
    let latestPersistedState: Record<string, unknown> | undefined = hydratedState;

    const logObserver = (event: RuntimeEvent & { runId?: string }): void => {
      for (const listener of pluginRegistry.eventListeners) {
        try { listener(event); } catch { /* isolate plugin listener errors */ }
      }
      if (useTui) {
        if (!tuiEventSubscribed) {
          earlyTuiEvents.push(event);
        } else {
          for (const listener of tuiEventListeners) {
            try { listener(event); } catch { /* isolate UI listener errors */ }
          }
        }
      }
      // Keep human run.log and --verbose stderr concise by skipping high-frequency pre-execution / non-exhausted ticks.
      if (event.type === 'tool.start') return;
      if (event.type === 'budget.tokens' && event.data?.exhausted !== true) return;
      const body = formatEventLine(event);
      const stamped = `${event.timestamp ?? new Date().toISOString()} ${body}`;
      appendFileSync(runLogPath, stamped, 'utf8');
      if (logPathOverride && logPathOverride !== runLogPath) appendFileSync(logPathOverride, stamped, 'utf8');
      if (verbose) stderr.write(body);
    };

    let telemetry: FileTelemetry | undefined;
    let runtime: Runtime | undefined;
    let reader: ReturnType<typeof createInterface> | undefined;
    let finalStatus = 'stopped';
    let stopListener: (() => void) | undefined;
    try {
      telemetry = new FileTelemetry(stateDirectory, modelConfigs, logObserver, {
        runId,
        onPersistState: state => {
          latestPersistedState = state;
          for (const listener of pluginRegistry.stateListeners) {
            try { listener(state); } catch { /* isolate plugin listener errors */ }
          }
          for (const listener of tuiStateListeners) {
            try { listener(state); } catch { /* isolate UI listener errors */ }
          }
        },
      });
      await writeFile(join(clawDirectory, 'latest.json'), `${JSON.stringify({ runId, directory: stateDirectory }, null, 2)}\n`, 'utf8');
      const workspaceTracker = new WorkspaceTracker();
      if (hydratedState?.touchedByMinion) workspaceTracker.hydrateTouched(hydratedState.touchedByMinion);
      const customSnapshotFactory = pluginRegistry.snapshotModes.get(snapshot);
      const snapshotAdapter = snapshot === 'noop'
        ? undefined
        : customSnapshotFactory
          ? customSnapshotFactory(workspace, config)
          : createSnapshotAdapter(workspace, 'git-shadow', { maxSnapshots: config.snapshotMaxCount, exclude: config.snapshotExclude });
      const baseCapabilities = [
        ...createWorkspaceCapabilities({ maxOutputChars: config.maxOutputChars, commandTimeoutMs: config.commandTimeoutMs, tracker: workspaceTracker }),
        // noop snapshots cannot roll anything back, so their three tools are not offered at all.
        ...createOrgCapabilities(snapshotAdapter, { tracker: workspaceTracker }),
        ...(mcpSession?.capabilities ?? []),
        ...pluginRegistry.capabilities,
      ];
      const capabilities = baseCapabilities.some(c => Boolean(c.bundle))
        ? [...baseCapabilities, createDiscoveryCapability()]
        : baseCapabilities;
      const limits = maxTokensOverride !== undefined
        ? { ...config.limits, maxTokens: maxTokensOverride, warnTokens: Math.floor(maxTokensOverride * 0.8) }
        : config.limits;
      const modelHints = buildModelHints(modelConfigs);
      const activeTelemetry = telemetry;
      const defaultRunner = new LlmRunner(adapter, { maxSteps: config.maxSteps, maxStalledSteps: config.maxStalledSteps });
      const runner = pluginRegistry.buildRunner(defaultRunner, adapter, config);
      const runtimeOptions = {
        workspace,
        runner,
        capabilities,
        telemetry: activeTelemetry,
        limits,
        validModels: Object.keys(config.models),
        ...(modelHints ? { modelHints } : {}),
        touchedFiles: (id: string) => workspaceTracker.touchedFiles(id),
        persistState: (state: JsonObject) => activeTelemetry.persistState(state),
      };
      runtime = hydratedState ? Runtime.hydrate(hydratedState, runtimeOptions) : new Runtime(runtimeOptions);
      const activeRuntime = runtime;

      if (useTui) {
        if (hydratedState && typeof hydratedState.status === 'string') {
          finalStatus = hydratedState.status;
        }
        let activeTurn: Promise<RuntimeResult> | undefined;
        let latestResult: RuntimeResult | undefined;
        let pendingHydratedWaiting = Boolean(hydratedState && !goal && hydratedState.status === 'waiting');
        const trackTurn = (promise: Promise<RuntimeResult>): Promise<RuntimeResult> => {
          const tracked = promise.then(res => {
            latestResult = res;
            finalStatus = res.status;
            return res;
          });
          activeTurn = tracked;
          return tracked;
        };
        const bridgeModels = Object.fromEntries(
          Object.entries(modelConfigs).map(([alias, cfg]) => [alias, {
            ...(cfg.description !== undefined ? { description: cfg.description } : {}),
            ...(cfg.inputCostPerMillion !== undefined ? { inputCostPerMillion: cfg.inputCostPerMillion } : {}),
            ...(cfg.cachedInputCostPerMillion !== undefined ? { cachedInputCostPerMillion: cfg.cachedInputCostPerMillion } : {}),
            ...(cfg.outputCostPerMillion !== undefined ? { outputCostPerMillion: cfg.outputCostPerMillion } : {}),
          }]),
        );
        const bridge: CliRuntimeBridge = {
          models: bridgeModels,
          workspace,
          runDir: stateDirectory,
          ...(config.ui ? { uiConfig: structuredClone(config.ui) } : {}),
          onEvent: listener => {
            tuiEventListeners.add(listener);
            if (!tuiEventSubscribed) {
              tuiEventSubscribed = true;
              for (const queued of earlyTuiEvents.splice(0)) {
                try { listener(queued); } catch { /* isolate UI listener errors */ }
              }
            }
            return () => { tuiEventListeners.delete(listener); };
          },
          onState: listener => {
            const hadNone = tuiStateListeners.size === 0;
            tuiStateListeners.add(listener);
            if (hadNone && latestPersistedState !== undefined) {
              try { listener(latestPersistedState); } catch { /* isolate UI listener errors */ }
            }
            return () => { tuiStateListeners.delete(listener); };
          },
          replyQuestion: async answer => {
            if (pendingHydratedWaiting) {
              pendingHydratedWaiting = false;
              await trackTurn(activeRuntime.continueRun(answer, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                resumedFrom: resumedFromRunId,
              }));
              return;
            }
            await trackTurn(activeRuntime.resume(answer));
          },
          continueRun: async (followUp, overrides) => {
            await trackTurn(activeRuntime.continueRun(followUp, {
              ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
              ...(resumedFromRunId ? { resumedFrom: resumedFromRunId } : {}),
              ...overrides,
            }));
          },
          sendFromUser: (content, targetId) => {
            activeRuntime.sendFromUser(content, targetId);
          },
          stop: reason => {
            activeRuntime.stop(reason ?? 'Interrupted by user');
          },
        };
        // Start TUI before runtime.start() so subscribers catch frame-0 runtime.start & root minion.spawn events.
        const tuiPromise = activeTuiHost(bridge);
        if (hydratedState) {
          const needsUserTextFirst = !goal && (hydratedState.status === 'waiting' || hydratedState.status === 'completed');
          if (!needsUserTextFirst) {
            void trackTurn(activeRuntime.continueRun(goal || undefined, {
              ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
              resumedFrom: resumedFromRunId,
            })).catch(() => {});
          }
        } else {
          const promptPath = config.promptFile ? resolve(config.promptFile) : fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
          const instructions = await readFile(promptPath, 'utf8');
          const initialGrants = capabilities.map(({ name, bundle }) => ({
            name,
            delegable: true,
            ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
          }));
          await activeRuntime.start({ name: 'initial', instructions, model: config.defaultModel, capabilities: initialGrants, initialMessage: goal });
          void trackTurn(activeRuntime.run()).catch(() => {});
        }
        await tuiPromise;
        activeRuntime.stop('Interrupted by user');
        if (activeTurn) await activeTurn.catch(() => {});
        finalStatus = latestResult?.status ?? finalStatus;
        return finalStatus === 'completed' ? 0 : 2;
      }

      stopListener = () => activeRuntime.stop('Interrupted by user');
      process.once('SIGINT', stopListener);
      process.once('SIGTERM', stopListener);
      let result: RuntimeResult;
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
        const initialGrants = capabilities.map(({ name, bundle }) => ({
          name,
          delegable: true,
          ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
        }));
        await runtime.start({ name: 'initial', instructions, model: config.defaultModel, capabilities: initialGrants, initialMessage: goal });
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
      if (stopListener) {
        process.removeListener('SIGINT', stopListener);
        process.removeListener('SIGTERM', stopListener);
      }
      await mcpSession?.close();
      if (telemetry && runtime) {
        const summary = telemetry.finish();
        const cached = summary.usage.cachedInputTokens ? ` (cached ${summary.usage.cachedInputTokens.toLocaleString('en-US')})` : '';
        const minionsCount = runtime.list().length;
        const sec = (summary.elapsedMs / 1000).toFixed(1);
        stdout.write(
          `\nSummary: ${finalStatus} | ${sec}s | ${summary.modelRequests} reqs | ${summary.toolCalls} tools | ${summary.usage.totalTokens.toLocaleString('en-US')} tokens${cached} | ${minionsCount} minion${minionsCount === 1 ? '' : 's'}\n`
          + `Log: ${logPathOverride ?? runLogPath}\n`
          + `State: ${stateDirectory}\n`,
        );
      }
    }
  } finally {
    await pluginRegistry.dispose();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
