#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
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
import { connectMcpCapabilities, type McpServerConfig, type McpServerStatus } from '../capabilities/mcp/index.js';
import { createSkillCapability, formatSkillUserPrompt, type DiscoveredSkill } from '../capabilities/skills/index.js';
import {
  PluginRegistry, loadPluginModule,
  type ClawPlugin, type CliRuntimeBridge, type CliTuiHost,
  type ModelProfileInfo, type ResourceStatusSummary,
} from '../host/index.js';
import type { Capability, JsonObject, ModelAdapter, ModelConfig, RuntimeEvent, RuntimeResult } from '../core/types/index.js';
import { loadConfig, type ClawConfig, type ClawLimitsConfig } from './config.js';
import {
  checkModelCredentials, getGlobalClawDir, listRecentRuns, loadClawEnvironment,
  loadLimitsFile, mergeLimitsConfigs, saveLimitsPatch, saveSettingsPatch,
  type DiscoveredEnvironment,
} from './home.js';
import { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory } from './trace.js';
import { launchCliTui, loadUserSkinConfig, watchRunTui, type CharsetMode } from '../tui/index.js';
import type { PanelId } from '../tui/ui/top-bar.js';

const CLI_VERSION = '0.1.0';

/** Embedded fallback prompt so standalone compiled binaries (`claw.exe` / `claw`) work without external asset files. */
export const DEFAULT_PRIME_PROMPT = `You are the initial minion (First Mate / helm coordinator): the user's sole entry point, team architect, and fallback supervisor. Choose internal roles, structure, and tools yourself—never ask the user how to organize minions.

Intake & clarification:
- Orient lightly from top-level briefs/layout without reading every sub-unit's implementation or loading full data/log tables into your context (sample a small 15–25 line range when inspecting schemas), and never ask facts already present in the workspace.
- Distinguish confirmed facts, high-impact unknowns (decisions that materially alter deliverables, feasibility, scale, budget/resource limits, timing/location, bundled secondary/work agendas, or hard constraints/accommodations), and minor details you can decide reasonably.
- When the user expects an executable/final outcome, high-impact unknowns remain, and guessing is not authorized: clarify BEFORE producing deliverables via \`org.ask_user\` (plain assistant text never reaches the user). Ask one compact, grouped set of questions directly—or delegate intake to a focused client-liaison minion (\`workspace.read\`, \`org.ask_user\`, \`org.send\`) via \`org.wait\` when iterative discovery helps—without running a tedious survey or repeating settled answers.
- When the user asks for a draft (e.g. 初稿), grounds the task in workspace specs (preserving any draft/pending status honestly), authorizes assumptions, or asks not to be questioned: proceed directly without \`org.ask_user\`, clearly distinguishing confirmed facts from assumptions/estimates and never presenting a draft as finalized.

Crew architecture & helm coordination:
- Keep deliverables proportional to what the user requested (never invent extra unrequested files), and never act as a pass-through dispatcher that dumps a whole task onto one single clone subagent:
  1. Trivial Q&A or tiny single-step inspection/edit: answer or complete it directly yourself via \`org.complete\` without spawning anyone.
  2. Substantive building, multi-part deliverables, or work benefiting from independent implementation + verification: lock shared contracts in \`brief\` and launch a self-running crew via \`org.spawn_team({ brief, members, gate?, stepBack: true })\` (batch crewmates and \`waitFor\` peers are auto-linked as \`contacts\` for direct peer messaging):
     - Write the shared mission, architecture, and interface contracts ONCE in top-level \`brief\`, keeping each member's \`instructions\` concise and specific to its own role.
     - Assign focused scope owners (\`writablePaths\`, plus \`org.send\` when cross-scope coordination or rework is plausible; never grant \`org.complete\` to upstream scope builders—they finish by replying without tool calls—and never split one tight cohesive file artificially across multiple writers).
     - Wire ONE downstream \`waitFor\` integrator/verifier as the sole crew member holding \`org.complete\` alongside \`org.send\` and \`org.wait\` (able to send targeted rework directly to scope owners via \`org.send\` + \`org.wait\` or patch small integration glue, verified against an objective \`gate\` when clear checks exist), route \`model\` aliases by cognitive difficulty, and pass \`stepBack: true\` so you sleep at the helm at 0 tokens (never \`org.wait\` on a crew that already owns \`org.complete\`).
  3. Coupled or uncertain root-cause problems: instead of reading the entire codebase/corpus yourself, either run focused diagnostic scout(s) first (\`org.spawn\` / \`org.spawn_team\` + \`org.wait\`) to gather facts before launching the build crew, or delegate sub-domains to sub-leads (\`delegable: true\` on \`org.spawn_team\`/\`org.spawn\` + \`org.wait\`).
- On multi-turn follow-ups where \`Live teammates\` already own relevant artifacts, reuse warm crewmates by batching \`org.configure\` and \`org.send\` (\`toIds\` multicast) in one reply—pass new turn briefs via \`initialMessage\` / \`org.send\` rather than rewriting base \`instructions\` so prefix caches stay warm—spawning new specialists only for net-new scopes, then step back. Intervene only on failure, deadlock, or limits.
`;

export interface MainOptions {
  /** Optional interactive TUI presentation host used when interactive TTY and !--plain && !--verbose. */
  tui?: CliTuiHost;
  /** Optional programmatic plugins applied alongside discovered plugins, config.plugins, and --plugin flags. */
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
    .filter(([, cfg]) => typeof cfg.inputCostPerMillion === 'number' && typeof cfg.outputCostPerMillion === 'number')
    .map(([alias, cfg]) => ({ alias, total: cfg.inputCostPerMillion! + cfg.outputCostPerMillion! }))
    .filter(entry => entry.total > 0);
  const minCost = priced.length >= 2 ? Math.min(...priced.map(entry => entry.total)) : 0;
  const hints: Record<string, string> = {};
  for (const [alias, cfg] of Object.entries(models)) {
    const parts: string[] = [];
    if (cfg.description?.trim()) parts.push(cfg.description.trim());
    const hasPrice = typeof cfg.inputCostPerMillion === 'number' && typeof cfg.outputCostPerMillion === 'number';
    const inCost = cfg.inputCostPerMillion ?? 0;
    const outCost = cfg.outputCostPerMillion ?? 0;
    const total = hasPrice ? inCost + outCost : 0;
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

async function loadPrimeInstructions(promptFile?: string): Promise<string> {
  if (promptFile) return readFile(resolve(promptFile), 'utf8');
  try {
    const bundledPath = fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
    return await readFile(bundledPath, 'utf8');
  } catch {
    return DEFAULT_PRIME_PROMPT;
  }
}

const VALUE_OPTIONS = new Set([
  '--config', '--model', '--workspace', '--snapshot', '--max-tokens', '--log', '--html', '--plugin',
  '--skin', '--avatar', '--speed', '--dump',
]);

const help = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [options] [--] ["goal"]
       clawminions resume [runDir|state.json|latest] [options] [--] ["answer or follow-up"]
       clawminions watch [runDir|latest|mock] [--workspace path] [--skin reef|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode] [--speed N]
       clawminions trace [runDir|latest] [--workspace path] [--html report.html]

Interactive standby:
  Run "clawminions" with no goal in any folder to enter interactive TUI mode.
  Inside TUI, use /model, /budget, /plugins, /mcp, /skills, /resume, /new, /stop, /reload, /trace, /help.

Configuration directories (auto-scanned when --config is not specified):
  Global:  ~/.clawminions/{models,plugins,mcp,skills} + limits.json + settings.json + .env
  Project: <workspace>/.clawminions/{models,plugins,mcp,skills} + limits.json + settings.json

Options (both "--opt value" and "--opt=value" are accepted; "--" ends option parsing):
  --model profile    Select model profile ID from models/<profile>.json
  --config path      Explicit single-file JSON config (bypasses ~/.clawminions directory scan)
  --workspace path   Shared artifact directory (default: current directory)
  --snapshot mode    Workspace rollback mode (default: limits.json or noop)
  --max-tokens N     Override limits.maxTokens for this run (recomputes default 80% warnTokens)
  --skin theme|path  TUI theme ('reef' | 'pink' | 'yellow' | 'green') or custom JSON skin file (default: reef)
  --avatar preset    TUI avatar preset ('kaomoji' | 'claw' | 'minimal' | 'none'; default: kaomoji)
  --dashboard        Use the full-screen panel layout instead of the default inline conversation
  --ascii / --unicode Force TUI character set (auto-detected by default)
  --no-bell          Disable terminal bell on org.ask_user pause
  --plugin path      Load an extension plugin module (repeatable)
  --log path         Also write human-readable event log to path (always written to .claw/runs/<runId>/run.log)
  --html path        (trace) Write self-contained HTML swimlane report to path
  --plain            Disable TUI even on interactive TTY (keep quiet CLI output)
  --verbose          Mirror event log to stderr in real time (disables TUI)
  --version, -v      Print version and exit
  --help, -h         Print this help without accessing models
`;

export async function main(args = process.argv.slice(2), mainOptions: MainOptions = {}): Promise<number> {
  const preDashEnd = args.indexOf('--');
  const preDash = preDashEnd >= 0 ? args.slice(0, preDashEnd) : args;
  if (preDash.includes('--help') || preDash.includes('-h')) { stdout.write(help); return 0; }
  if (preDash.includes('--version') || preDash.includes('-v')) { stdout.write(`clawminions v${CLI_VERSION}\n`); return 0; }

  const mode = args[0] === 'trace'
    ? 'trace'
    : args[0] === 'watch'
      ? 'watch'
      : args[0] === 'resume'
        ? 'resume'
        : 'run';
  const rawArgs = mode === 'run' ? args : args.slice(1);
  let explicitConfigPath: string | undefined;
  let requestedModelProfile: string | undefined;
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
      if (optName === '--config') explicitConfigPath = value;
      if (optName === '--model') requestedModelProfile = value.trim();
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

  const isInteractive = mainOptions.isTTY ?? Boolean(stdin.isTTY && stdout.isTTY);
  const useTui = Boolean(isInteractive && !plain && !verbose);

  const resumeTarget = mode === 'resume'
    ? (positional[0] ?? (useTui ? 'latest' : undefined))
    : undefined;
  const goal = (mode === 'resume' ? positional.slice(1) : positional).join(' ').trim();

  if (mode === 'run' && !goal && !useTui) {
    stdout.write(help);
    return 1;
  }
  if (mode === 'resume' && !resumeTarget) {
    throw new Error('resume requires a run directory, state.json path, or "latest"');
  }

  await loadDotEnvFile(resolve(workspace, '.env'));
  await loadDotEnvFile(resolve('.env'));
  if (!explicitConfigPath) {
    await loadDotEnvFile(join(getGlobalClawDir(), '.env'));
  }

  const pluginRegistry = new PluginRegistry();
  let mcpSession: Awaited<ReturnType<typeof connectMcpCapabilities>> | undefined;

  try {
    let config: ClawConfig;
    let discoveredEnv: DiscoveredEnvironment | undefined;
    let activeLimitsConfig: ClawLimitsConfig;
    let pluginLoadDiagnostics: Array<{ id: string; error: string }> = [];
    let currentSkills: DiscoveredSkill[] = [];
    let mcpStatuses: Array<McpServerStatus & { source: 'global' | 'project' | 'config'; enabled: boolean }> = [];

    if (explicitConfigPath) {
      config = await loadConfig(explicitConfigPath);
      activeLimitsConfig = mergeLimitsConfigs([{
        limits: config.limits,
        maxSteps: config.maxSteps,
        maxStalledSteps: config.maxStalledSteps,
        maxOutputChars: config.maxOutputChars,
        commandTimeoutMs: config.commandTimeoutMs,
        requestTimeoutMs: config.requestTimeoutMs,
        streamIdleTimeoutMs: config.streamIdleTimeoutMs,
        maxRetries: config.maxRetries,
        retryBaseDelayMs: config.retryBaseDelayMs,
        maxRetryDelayMs: config.maxRetryDelayMs,
        snapshot: config.snapshot,
        snapshotMaxCount: config.snapshotMaxCount,
        snapshotExclude: config.snapshotExclude,
      }]);
    } else {
      discoveredEnv = await loadClawEnvironment({
        workspace,
        requestedProfileId: requestedModelProfile,
        scaffold: true,
      });
      if (requestedModelProfile && (!discoveredEnv.activeProfile || discoveredEnv.activeProfile.id.toLowerCase() !== requestedModelProfile.toLowerCase())) {
        const available = discoveredEnv.profiles.map(p => p.id).join(', ') || '(none)';
        throw new Error(`Unknown model profile "${requestedModelProfile}". Available in models/: ${available}`);
      }
      if (!discoveredEnv.activeProfile) {
        throw new Error(`No model profiles found in ${join(discoveredEnv.globalDir, 'models')}`);
      }
      activeLimitsConfig = structuredClone(discoveredEnv.limitsConfig);
      currentSkills = discoveredEnv.skills;
      const enabledMcpMap: Record<string, McpServerConfig> = {};
      for (const entry of discoveredEnv.mcpServers) {
        if (entry.enabled) enabledMcpMap[entry.name] = entry.config;
      }
      config = {
        defaultModel: discoveredEnv.activeProfile.defaultModel,
        models: structuredClone(discoveredEnv.activeProfile.models),
        ...activeLimitsConfig,
        ...(discoveredEnv.settings.promptFile ? { promptFile: discoveredEnv.settings.promptFile } : {}),
        ...(Object.keys(enabledMcpMap).length ? { mcpServers: enabledMcpMap } : {}),
      };
    }

    if (maxTokensOverride !== undefined) {
      activeLimitsConfig = mergeLimitsConfigs([
        activeLimitsConfig,
        { limits: { maxTokens: maxTokensOverride, warnTokens: Math.floor(maxTokensOverride * 0.8) } },
      ]);
      config.limits = activeLimitsConfig.limits;
    }

    // Apply discovered plugins (tolerant per plugin) + explicit config.plugins / --plugin / programmatic plugins.
    const loadActivePlugins = async (cacheBust = false): Promise<void> => {
      await pluginRegistry.reset();
      pluginLoadDiagnostics = [];
      if (discoveredEnv) {
        for (const plug of discoveredEnv.plugins) {
          if (!plug.enabled) continue;
          try {
            const mod = await loadPluginModule(plug.entryPath, workspace, { cacheBust });
            await pluginRegistry.apply(mod, config, workspace);
          } catch (err) {
            pluginLoadDiagnostics.push({ id: plug.id, error: err instanceof Error ? err.message : String(err) });
          }
        }
      }
      for (const spec of [...(config.plugins ?? []), ...cliPluginPaths]) {
        const mod = await loadPluginModule(spec, process.cwd(), { cacheBust });
        await pluginRegistry.apply(mod, config, workspace);
      }
      for (const inlinePlugin of mainOptions.plugins ?? []) {
        await pluginRegistry.apply(inlinePlugin, config, workspace);
      }
      if (mainOptions.tui) pluginRegistry.tuiHost = mainOptions.tui;
    };
    await loadActivePlugins(false);

    // Fire initial model-switch hook so plugins that manage companion limits JSONs can adjust activeLimitsConfig.
    const applyLimitsPatch = (patch: ClawLimitsConfig): void => {
      activeLimitsConfig = mergeLimitsConfigs([activeLimitsConfig, patch]);
      Object.assign(config, activeLimitsConfig);
    };
    if (discoveredEnv?.activeProfile) {
      await pluginRegistry.notifyModelSwitch({
        profile: {
          id: discoveredEnv.activeProfile.id,
          name: discoveredEnv.activeProfile.name,
          description: discoveredEnv.activeProfile.description,
          source: discoveredEnv.activeProfile.source,
          filePath: discoveredEnv.activeProfile.filePath,
          defaultModel: discoveredEnv.activeProfile.defaultModel,
          models: discoveredEnv.activeProfile.models,
          meta: discoveredEnv.activeProfile.meta,
        },
        workspace,
        getLimits: () => structuredClone(activeLimitsConfig),
        setLimits: applyLimitsPatch,
        loadLimitsFile,
      });
    }

    const resolveEffectiveSnapshot = (): string => snapshotMode ?? activeLimitsConfig.snapshot ?? config.snapshot ?? 'noop';
    const initialSnapshot = resolveEffectiveSnapshot();
    if (initialSnapshot !== 'noop' && initialSnapshot !== 'git-shadow' && !pluginRegistry.snapshotModes.has(initialSnapshot)) {
      throw new Error(`--snapshot must be noop, git-shadow, or a plugin-registered snapshot mode (got "${initialSnapshot}")`);
    }

    let modelConfigs = config.models;
    const defaultAdapter = new OpenAIAdapter(modelConfigs, {
      maxRetries: activeLimitsConfig.maxRetries,
      retryBaseDelayMs: activeLimitsConfig.retryBaseDelayMs,
      maxRetryDelayMs: activeLimitsConfig.maxRetryDelayMs,
      requestTimeoutMs: activeLimitsConfig.requestTimeoutMs,
      streamIdleTimeoutMs: activeLimitsConfig.streamIdleTimeoutMs,
    });

    // Strict preflight upfront unless entering zero-arg interactive standby (where user can run /model or /reload first).
    const isStandbyEntry = useTui && mode === 'run' && !goal;
    if (!pluginRegistry.modelAdapterFactory && !isStandbyEntry) {
      const problems = defaultAdapter.preflight();
      if (problems.length) throw new Error(`Model configuration check failed:\n  - ${problems.join('\n  - ')}`);
    }
    let adapter: ModelAdapter = pluginRegistry.modelAdapterFactory
      ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
      : defaultAdapter;
    const liveAdapter: ModelAdapter = {
      complete: req => adapter.complete(req),
      contextWindowTokens: model => adapter.contextWindowTokens?.(model),
    };

    const loadHydratedState = async (target: string): Promise<{ state: JsonObject; fromRunId: string }> => {
      const candidate = target !== 'latest' ? resolve(target) : undefined;
      const isFile = candidate ? (await stat(candidate).catch(() => null))?.isFile() === true : false;
      const stateFile = isFile ? candidate! : join(await resolveRunDirectory(target, workspace), 'state.json');
      const parsed = JSON.parse(await readFile(stateFile, 'utf8')) as JsonObject;
      return {
        state: parsed,
        fromRunId: typeof parsed.runId === 'string' ? parsed.runId : stateFile,
      };
    };

    let hydratedState: JsonObject | undefined;
    let resumedFromRunId: string | undefined;
    if (mode === 'resume' && resumeTarget) {
      const loaded = await loadHydratedState(resumeTarget);
      hydratedState = loaded.state;
      resumedFromRunId = loaded.fromRunId;
    }

    // Connect MCP servers (strict in --config mode; fault-tolerant in auto-discovered directory mode).
    const connectActiveMcp = async (): Promise<void> => {
      await mcpSession?.close();
      mcpSession = undefined;
      mcpStatuses = [];
      if (explicitConfigPath) {
        if (config.mcpServers && Object.keys(config.mcpServers).length) {
          mcpSession = await connectMcpCapabilities(config.mcpServers, { workspace });
          mcpStatuses = mcpSession.statuses.map(s => ({ ...s, source: 'config' as const, enabled: true }));
        }
      } else if (discoveredEnv) {
        const allServersMap: Record<string, McpServerConfig> = {};
        for (const entry of discoveredEnv.mcpServers) {
          allServersMap[entry.name] = { ...entry.config, enabled: entry.enabled };
        }
        if (Object.keys(allServersMap).length) {
          mcpSession = await connectMcpCapabilities(allServersMap, { workspace, tolerant: true });
          mcpStatuses = mcpSession.statuses.map(stItem => {
            const meta = discoveredEnv!.mcpServers.find(e => e.name === stItem.name);
            return {
              ...stItem,
              source: meta?.source ?? 'global',
              enabled: meta?.enabled ?? true,
            };
          });
        }
      }
    };
    await connectActiveMcp();

    const clawDirectory = join(workspace, '.claw');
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

    const tuiEventListeners = new Set<(event: RuntimeEvent & { runId?: string }) => void>();
    const tuiStateListeners = new Set<(state: Record<string, unknown>) => void>();
    const earlyTuiEvents: Array<RuntimeEvent & { runId?: string }> = [];
    let tuiEventSubscribed = false;
    let latestPersistedState: Record<string, unknown> | undefined = hydratedState;

    let runId = '';
    let stateDirectory = join(clawDirectory, 'runs', 'standby');
    let runLogPath = '';
    let telemetry: FileTelemetry | undefined;
    let runtime: Runtime | undefined;
    let reader: ReturnType<typeof createInterface> | undefined;
    let finalStatus = 'stopped';
    let stopListener: (() => void) | undefined;

    const emitUiEvent = (event: RuntimeEvent & { runId?: string }): void => {
      if (!useTui) return;
      if (!tuiEventSubscribed) {
        earlyTuiEvents.push(event);
      } else {
        for (const listener of tuiEventListeners) {
          try { listener(event); } catch { /* isolate UI listener errors */ }
        }
      }
    };

    const logObserver = (event: RuntimeEvent & { runId?: string }): void => {
      for (const listener of pluginRegistry.eventListeners) {
        try { listener(event); } catch { /* isolate plugin listener errors */ }
      }
      emitUiEvent(event);
      if (event.type === 'tool.start') return;
      if (event.type === 'budget.tokens' && event.data?.exhausted !== true) return;
      const body = formatEventLine(event);
      const stamped = `${event.timestamp ?? new Date().toISOString()} ${body}`;
      if (runLogPath) appendFileSync(runLogPath, stamped, 'utf8');
      if (logPathOverride && logPathOverride !== runLogPath) appendFileSync(logPathOverride, stamped, 'utf8');
      if (verbose) stderr.write(body);
    };

    const buildCapabilitiesList = (workspaceTracker: WorkspaceTracker): Capability[] => {
      const snap = resolveEffectiveSnapshot();
      const customSnapshotFactory = pluginRegistry.snapshotModes.get(snap);
      const snapshotAdapter = snap === 'noop'
        ? undefined
        : customSnapshotFactory
          ? customSnapshotFactory(workspace, config)
          : createSnapshotAdapter(workspace, 'git-shadow', {
              maxSnapshots: activeLimitsConfig.snapshotMaxCount ?? config.snapshotMaxCount,
              exclude: activeLimitsConfig.snapshotExclude ?? config.snapshotExclude,
            });
      const enabledSkills = currentSkills.filter(s => s.enabled);
      const baseCapabilities: Capability[] = [
        ...createWorkspaceCapabilities({
          maxOutputChars: activeLimitsConfig.maxOutputChars ?? config.maxOutputChars,
          commandTimeoutMs: activeLimitsConfig.commandTimeoutMs ?? config.commandTimeoutMs,
          tracker: workspaceTracker,
        }),
        ...createOrgCapabilities(snapshotAdapter, { tracker: workspaceTracker }),
        ...(enabledSkills.length ? [createSkillCapability(() => currentSkills)] : []),
        ...(mcpSession?.capabilities ?? []),
        ...pluginRegistry.capabilities,
      ];
      return baseCapabilities.some(c => Boolean(c.bundle))
        ? [...baseCapabilities, createDiscoveryCapability()]
        : baseCapabilities;
    };

    const getPromptSkillCatalog = (): Array<{ name: string; description: string }> =>
      currentSkills
        .filter(s => s.enabled && !s.disableModelInvocation)
        .map(s => ({ name: s.name, description: s.description }));

    const initRunSession = async (hydrateFrom?: JsonObject): Promise<{ runtime: Runtime; capabilities: Capability[] }> => {
      if (telemetry && runtime) {
        telemetry.finish();
      }
      runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
      stateDirectory = join(clawDirectory, 'runs', runId);
      runLogPath = join(stateDirectory, 'run.log');
      const activeTelemetry = new FileTelemetry(stateDirectory, modelConfigs, logObserver, {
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
      telemetry = activeTelemetry;
      await writeFile(join(clawDirectory, 'latest.json'), `${JSON.stringify({ runId, directory: stateDirectory }, null, 2)}\n`, 'utf8');

      const workspaceTracker = new WorkspaceTracker();
      if (hydrateFrom?.touchedByMinion) workspaceTracker.hydrateTouched(hydrateFrom.touchedByMinion);
      const capabilities = buildCapabilitiesList(workspaceTracker);
      const modelHints = buildModelHints(modelConfigs);
      const defaultRunner = new LlmRunner(liveAdapter, {
        maxSteps: activeLimitsConfig.maxSteps ?? config.maxSteps,
        maxStalledSteps: activeLimitsConfig.maxStalledSteps ?? config.maxStalledSteps,
      });
      const runner = pluginRegistry.buildRunner(defaultRunner, liveAdapter, config);
      const skillCatalog = getPromptSkillCatalog();
      const runtimeOptions = {
        workspace,
        runner,
        capabilities,
        telemetry: activeTelemetry,
        limits: activeLimitsConfig.limits,
        validModels: Object.keys(modelConfigs),
        ...(modelHints ? { modelHints } : {}),
        ...(skillCatalog.length ? { availableSkills: skillCatalog } : {}),
        touchedFiles: (id: string) => workspaceTracker.touchedFiles(id),
        persistState: (state: JsonObject) => activeTelemetry.persistState(state),
      };
      runtime = hydrateFrom ? Runtime.hydrate(hydrateFrom, runtimeOptions) : new Runtime(runtimeOptions);
      return { runtime, capabilities };
    };

    try {
      if (useTui) {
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

        // Initialize session immediately unless entering zero-arg standby
        let sessionCapabilities: Capability[] = [];
        if (!isStandbyEntry) {
          const initialized = await initRunSession(hydratedState);
          sessionCapabilities = initialized.capabilities;
          if (hydratedState && typeof hydratedState.status === 'string') {
            finalStatus = hydratedState.status;
          }
        } else {
          finalStatus = 'completed';
        }

        const bridgeModels: Record<string, {
          description?: string;
          inputCostPerMillion?: number;
          cachedInputCostPerMillion?: number;
          cacheWriteCostPerMillion?: number;
          outputCostPerMillion?: number;
        }> = {};
        const syncBridgeModels = (sourceModels: Record<string, ModelConfig>): void => {
          for (const key of Object.keys(bridgeModels)) delete bridgeModels[key];
          for (const [alias, cfg] of Object.entries(sourceModels)) {
            bridgeModels[alias] = {
              ...(cfg.description !== undefined ? { description: cfg.description } : {}),
              ...(cfg.inputCostPerMillion !== undefined ? { inputCostPerMillion: cfg.inputCostPerMillion } : {}),
              ...(cfg.cachedInputCostPerMillion !== undefined ? { cachedInputCostPerMillion: cfg.cachedInputCostPerMillion } : {}),
              ...(cfg.cacheWriteCostPerMillion !== undefined ? { cacheWriteCostPerMillion: cfg.cacheWriteCostPerMillion } : {}),
              ...(cfg.outputCostPerMillion !== undefined ? { outputCostPerMillion: cfg.outputCostPerMillion } : {}),
            };
          }
        };
        syncBridgeModels(modelConfigs);

        const buildProfileList = (): ModelProfileInfo[] => {
          if (!discoveredEnv) {
            const creds = checkModelCredentials(modelConfigs);
            return [{
              id: 'config',
              name: explicitConfigPath ?? 'config',
              source: 'config',
              filePath: resolve(explicitConfigPath ?? 'claw.config.local.json'),
              defaultModel: config.defaultModel,
              aliases: Object.keys(modelConfigs),
              models: structuredClone(modelConfigs),
              ready: creds.ready,
              missingEnv: creds.missingEnv,
              active: true,
            }];
          }
          return discoveredEnv.profiles.map(p => {
            const creds = checkModelCredentials(p.models);
            return {
              id: p.id,
              name: p.name,
              ...(p.description ? { description: p.description } : {}),
              source: p.source,
              filePath: p.filePath,
              defaultModel: p.defaultModel,
              aliases: Object.keys(p.models),
              models: structuredClone(p.models),
              ...(p.meta ? { meta: structuredClone(p.meta) } : {}),
              ready: creds.ready,
              missingEnv: creds.missingEnv,
              active: discoveredEnv?.activeProfile?.id === p.id,
            };
          });
        };

        const buildResourceStatus = (): ResourceStatusSummary => ({
          globalDir: discoveredEnv?.globalDir,
          projectDir: discoveredEnv?.projectDir,
          activeProfileId: discoveredEnv?.activeProfile?.id ?? 'config',
          activeProfileName: discoveredEnv?.activeProfile?.name ?? explicitConfigPath,
          plugins: [
            ...(discoveredEnv?.plugins.map(p => ({
              id: p.id,
              name: p.name,
              source: p.source,
              enabled: p.enabled,
              entryPath: p.entryPath,
              error: pluginLoadDiagnostics.find(d => d.id === p.id)?.error,
            })) ?? []),
            ...cliPluginPaths.map(p => ({
              id: p,
              name: p,
              source: 'cli' as const,
              enabled: true,
              entryPath: resolve(p),
            })),
          ],
          mcp: mcpStatuses,
          skills: currentSkills.map(s => ({
            name: s.name,
            description: s.description,
            source: s.source,
            enabled: s.enabled,
            ...(s.disableModelInvocation ? { disableModelInvocation: true } : {}),
          })),
          warnings: discoveredEnv?.warnings ?? [],
        });

        const launchFreshGoal = async (goalText: string): Promise<void> => {
          if (!pluginRegistry.modelAdapterFactory) {
            const problems = defaultAdapter.preflight();
            if (problems.length) {
              emitUiEvent({
                type: 'model.error',
                timestamp: new Date().toISOString(),
                data: { error: `Model configuration check failed: ${problems.join('; ')}`, kind: 'auth' },
              });
              return;
            }
          }
          const initialized = runtime && runtime.list().length === 0
            ? { runtime, capabilities: sessionCapabilities }
            : await initRunSession();
          sessionCapabilities = initialized.capabilities;
          const instructions = await loadPrimeInstructions(config.promptFile);
          const initialGrants = sessionCapabilities.map(({ name, bundle }) => ({
            name,
            delegable: true,
            ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
          }));
          await initialized.runtime.start({
            name: 'initial',
            instructions,
            model: config.defaultModel,
            capabilities: initialGrants,
            initialMessage: goalText,
          });
          void trackTurn(initialized.runtime.run()).catch(() => {});
        };

        const bridge: CliRuntimeBridge = {
          models: bridgeModels,
          workspace,
          get runDir() { return stateDirectory; },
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
          startGoal: async firstGoal => {
            await launchFreshGoal(firstGoal);
          },
          startNewSession: async nextGoal => {
            runtime?.stop('Started new session');
            if (activeTurn) await activeTurn.catch(() => {});
            runtime = undefined;
            latestResult = undefined;
            latestPersistedState = undefined;
            pendingHydratedWaiting = false;
            resumedFromRunId = undefined;
            finalStatus = 'completed';
            if (nextGoal?.trim()) {
              await launchFreshGoal(nextGoal.trim());
            }
          },
          listRecentRuns: () => listRecentRuns(workspace),
          switchSessionToRun: async runIdOrDir => {
            runtime?.stop('Switched session');
            if (activeTurn) await activeTurn.catch(() => {});
            const loaded = await loadHydratedState(runIdOrDir);
            hydratedState = loaded.state;
            resumedFromRunId = loaded.fromRunId;
            latestPersistedState = hydratedState;
            const initialized = await initRunSession(hydratedState);
            sessionCapabilities = initialized.capabilities;
            pendingHydratedWaiting = hydratedState.status === 'waiting';
            finalStatus = typeof hydratedState.status === 'string' ? hydratedState.status : 'stopped';
            for (const listener of tuiStateListeners) {
              try { listener(hydratedState); } catch { /* isolate UI listener errors */ }
            }
          },
          listModelProfiles: buildProfileList,
          switchModelProfile: async profileId => {
            if (!discoveredEnv) throw new Error('Cannot switch model profiles when running with explicit --config');
            const target = discoveredEnv.profiles.find(
              p => p.id === profileId || p.id.toLowerCase() === profileId.toLowerCase(),
            );
            if (!target) {
              throw new Error(`Unknown model profile "${profileId}". Available: ${discoveredEnv.profiles.map(p => p.id).join(', ')}`);
            }
            const previousProfileId = discoveredEnv.activeProfile?.id;
            discoveredEnv.activeProfile = target;
            config.defaultModel = target.defaultModel;
            config.models = structuredClone(target.models);
            modelConfigs = config.models;

            await pluginRegistry.notifyModelSwitch({
              profile: {
                id: target.id,
                name: target.name,
                description: target.description,
                source: target.source,
                filePath: target.filePath,
                defaultModel: target.defaultModel,
                models: target.models,
                meta: target.meta,
              },
              previousProfileId,
              workspace,
              getLimits: () => structuredClone(activeLimitsConfig),
              setLimits: applyLimitsPatch,
              loadLimitsFile,
            });

            defaultAdapter.setModels(modelConfigs, {
              maxRetries: activeLimitsConfig.maxRetries,
              retryBaseDelayMs: activeLimitsConfig.retryBaseDelayMs,
              maxRetryDelayMs: activeLimitsConfig.maxRetryDelayMs,
              requestTimeoutMs: activeLimitsConfig.requestTimeoutMs,
              streamIdleTimeoutMs: activeLimitsConfig.streamIdleTimeoutMs,
            });
            if (pluginRegistry.modelAdapterFactory) {
              adapter = pluginRegistry.modelAdapterFactory(modelConfigs, config);
            } else {
              adapter = defaultAdapter;
            }
            telemetry?.setPrices(modelConfigs);
            syncBridgeModels(modelConfigs);
            runtime?.updateConfig({
              defaultModel: config.defaultModel,
              validModels: Object.keys(modelConfigs),
              modelHints: buildModelHints(modelConfigs) ?? {},
              limits: activeLimitsConfig.limits,
            });
            await saveSettingsPatch(discoveredEnv.activeProfileTargetDir, { activeModelProfile: target.id });
            return buildProfileList().find(p => p.id === target.id)!;
          },
          getLimitsConfig: () => structuredClone(activeLimitsConfig),
          updateLimitsConfig: async (patch, opts) => {
            applyLimitsPatch(patch);
            defaultAdapter.setModels(modelConfigs, {
              maxRetries: activeLimitsConfig.maxRetries,
              retryBaseDelayMs: activeLimitsConfig.retryBaseDelayMs,
              maxRetryDelayMs: activeLimitsConfig.maxRetryDelayMs,
              requestTimeoutMs: activeLimitsConfig.requestTimeoutMs,
              streamIdleTimeoutMs: activeLimitsConfig.streamIdleTimeoutMs,
            });
            runtime?.updateConfig({ limits: activeLimitsConfig.limits });
            if (opts?.persist && discoveredEnv) {
              await saveLimitsPatch(discoveredEnv.limitsTargetFile, activeLimitsConfig);
            }
            return structuredClone(activeLimitsConfig);
          },
          getResourceStatus: buildResourceStatus,
          toggleResource: async (kind, id, explicitEnabled) => {
            if (!discoveredEnv) throw new Error('Resource toggling requires directory configuration mode');
            const listKey = kind === 'plugin' ? 'disabledPlugins' : kind === 'mcp' ? 'disabledMcp' : 'disabledSkills';
            const currentDisabled = new Set(discoveredEnv.settings[listKey] ?? []);
            const nextEnabled = explicitEnabled ?? currentDisabled.has(id);
            if (nextEnabled) currentDisabled.delete(id);
            else currentDisabled.add(id);
            const arr = [...currentDisabled];
            discoveredEnv.settings[listKey] = arr;
            await saveSettingsPatch(discoveredEnv.globalDir, { [listKey]: arr });
            if (kind === 'skill') {
              for (const s of currentSkills) {
                if (s.name === id || s.name.toLowerCase() === id.toLowerCase()) s.enabled = nextEnabled;
              }
              runtime?.updateConfig({ availableSkills: getPromptSkillCatalog() });
            } else if (kind === 'mcp') {
              for (const m of discoveredEnv.mcpServers) {
                if (m.name === id) m.enabled = nextEnabled;
              }
              await connectActiveMcp();
            } else {
              for (const p of discoveredEnv.plugins) {
                if (p.id === id) p.enabled = nextEnabled;
              }
              await loadActivePlugins(true);
              adapter = pluginRegistry.modelAdapterFactory
                ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
                : defaultAdapter;
            }
            return nextEnabled;
          },
          reloadResources: async () => {
            await loadDotEnvFile(resolve(workspace, '.env'));
            if (!explicitConfigPath) {
              await loadDotEnvFile(join(getGlobalClawDir(), '.env'));
              discoveredEnv = await loadClawEnvironment({
                workspace,
                requestedProfileId: discoveredEnv?.activeProfile?.id,
                scaffold: false,
              });
              currentSkills = discoveredEnv.skills;
              activeLimitsConfig = structuredClone(discoveredEnv.limitsConfig);
              if (discoveredEnv.activeProfile) {
                config.defaultModel = discoveredEnv.activeProfile.defaultModel;
                config.models = structuredClone(discoveredEnv.activeProfile.models);
                modelConfigs = config.models;
                defaultAdapter.setModels(modelConfigs);
                telemetry?.setPrices(modelConfigs);
                syncBridgeModels(modelConfigs);
              }
              await loadActivePlugins(true);
              if (discoveredEnv.activeProfile) {
                await pluginRegistry.notifyModelSwitch({
                  profile: {
                    id: discoveredEnv.activeProfile.id,
                    name: discoveredEnv.activeProfile.name,
                    description: discoveredEnv.activeProfile.description,
                    source: discoveredEnv.activeProfile.source,
                    filePath: discoveredEnv.activeProfile.filePath,
                    defaultModel: discoveredEnv.activeProfile.defaultModel,
                    models: discoveredEnv.activeProfile.models,
                    meta: discoveredEnv.activeProfile.meta,
                  },
                  workspace,
                  getLimits: () => structuredClone(activeLimitsConfig),
                  setLimits: applyLimitsPatch,
                  loadLimitsFile,
                });
              }
              adapter = pluginRegistry.modelAdapterFactory
                ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
                : defaultAdapter;
              await connectActiveMcp();
              runtime?.updateConfig({
                defaultModel: config.defaultModel,
                validModels: Object.keys(modelConfigs),
                modelHints: buildModelHints(modelConfigs) ?? {},
                availableSkills: getPromptSkillCatalog(),
                limits: activeLimitsConfig.limits,
              });
            } else {
              await loadActivePlugins(true);
              adapter = pluginRegistry.modelAdapterFactory
                ? pluginRegistry.modelAdapterFactory(modelConfigs, config)
                : defaultAdapter;
            }
            return buildResourceStatus();
          },
          expandSkillCommand: async (skillName, taskText) => {
            const match = currentSkills.find(s => s.name === skillName || s.name.toLowerCase() === skillName.toLowerCase());
            if (!match) {
              const names = currentSkills.map(s => s.name).join(', ') || '(none)';
              throw new Error(`Unknown skill "${skillName}". Installed skills: ${names}`);
            }
            return formatSkillUserPrompt(match, taskText);
          },
          exportTraceReport: async outputPath => {
            const targetRunDir = existsSync(join(stateDirectory, 'events.jsonl'))
              ? stateDirectory
              : await resolveRunDirectory('latest', workspace);
            const report = await analyzeRun(targetRunDir);
            const outFile = outputPath ? resolve(workspace, outputPath) : join(targetRunDir, 'trace.html');
            await writeFile(outFile, renderTraceHtml(report), 'utf8');
            return outFile;
          },
          listPluginCommands: () => pluginRegistry.commands,
          runPluginCommand: async (name, cmdArgs, notify) => {
            const found = pluginRegistry.commands.find(
              c => c.name.toLowerCase() === name.toLowerCase() || c.aliases?.some(a => a.toLowerCase() === name.toLowerCase()),
            );
            if (!found) throw new Error(`Unknown plugin command: /${name}`);
            return found.execute(cmdArgs, {
              workspace,
              activeProfileId: discoveredEnv?.activeProfile?.id,
              getLimits: () => structuredClone(activeLimitsConfig),
              setLimits: patch => {
                applyLimitsPatch(patch);
                runtime?.updateConfig({ limits: activeLimitsConfig.limits });
              },
              loadLimitsFile,
              notify,
            });
          },
          replyQuestion: async answer => {
            if (!runtime) return;
            if (pendingHydratedWaiting) {
              pendingHydratedWaiting = false;
              await trackTurn(runtime.continueRun(answer, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                resumedFrom: resumedFromRunId,
              }));
              return;
            }
            await trackTurn(runtime.resume(answer));
          },
          continueRun: async (followUp, overrides) => {
            if (!runtime) {
              await launchFreshGoal(followUp);
              return;
            }
            if (!pluginRegistry.modelAdapterFactory) {
              const problems = defaultAdapter.preflight();
              if (problems.length) {
                emitUiEvent({
                  type: 'model.error',
                  timestamp: new Date().toISOString(),
                  data: { error: `Model configuration check failed: ${problems.join('; ')}`, kind: 'auth' },
                });
                return;
              }
            }
            await trackTurn(runtime.continueRun(followUp, {
              maxTokens: overrides?.maxTokens ?? activeLimitsConfig.limits?.maxTokens,
              ...(resumedFromRunId ? { resumedFrom: resumedFromRunId } : {}),
              ...overrides,
            }));
          },
          sendFromUser: (content, targetId) => {
            runtime?.sendFromUser(content, targetId);
          },
          stop: reason => {
            runtime?.stop(reason ?? 'Interrupted by user');
          },
        };

        // Start TUI before runtime.start() so subscribers catch frame-0 runtime.start & root minion.spawn events.
        const tuiPromise = activeTuiHost(bridge);
        if (!isStandbyEntry && runtime) {
          if (hydratedState) {
            const needsUserTextFirst = !goal && (hydratedState.status === 'waiting' || hydratedState.status === 'completed');
            if (!needsUserTextFirst) {
              void trackTurn(runtime.continueRun(goal || undefined, {
                ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
                resumedFrom: resumedFromRunId,
              })).catch(() => {});
            }
          } else {
            const instructions = await loadPrimeInstructions(config.promptFile);
            const initialGrants = sessionCapabilities.map(({ name, bundle }) => ({
              name,
              delegable: true,
              ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
            }));
            await runtime.start({
              name: 'initial',
              instructions,
              model: config.defaultModel,
              capabilities: initialGrants,
              initialMessage: goal,
            });
            void trackTurn(runtime.run()).catch(() => {});
          }
        }
        await tuiPromise;
        runtime?.stop('Interrupted by user');
        if (activeTurn) await activeTurn.catch(() => {});
        if (!runtime) return 0;
        finalStatus = latestResult?.status ?? finalStatus;
        return finalStatus === 'completed' ? 0 : 2;
      }

      // Non-TUI / --plain / --verbose execution path
      const initialized = await initRunSession(hydratedState);
      const activeRuntime = initialized.runtime;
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
        result = await activeRuntime.continueRun(resumeInput, {
          ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
          resumedFrom: resumedFromRunId,
        });
      } else {
        let effectiveGoal = goal;
        if (effectiveGoal.toLowerCase().startsWith('/skill:')) {
          const rest = effectiveGoal.slice('/skill:'.length).trim();
          const sp = rest.indexOf(' ');
          const sName = sp >= 0 ? rest.slice(0, sp).trim() : rest;
          const sTask = sp >= 0 ? rest.slice(sp + 1).trim() : '';
          const match = currentSkills.find(s => s.name === sName || s.name.toLowerCase() === sName.toLowerCase());
          if (!match) throw new Error(`Unknown skill "${sName}"`);
          effectiveGoal = await formatSkillUserPrompt(match, sTask);
        }
        const instructions = await loadPrimeInstructions(config.promptFile);
        const initialGrants = initialized.capabilities.map(({ name, bundle }) => ({
          name,
          delegable: true,
          ...(bundle && !mcpSession?.immediateNames.has(name) && !pluginRegistry.immediateCapabilityNames.has(name) ? { deferred: true } : {}),
        }));
        await activeRuntime.start({
          name: 'initial',
          instructions,
          model: config.defaultModel,
          capabilities: initialGrants,
          initialMessage: effectiveGoal,
        });
        result = await activeRuntime.run();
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
        result = await activeRuntime.resume(answer);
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
        const cached = summary.usage.cachedInputTokens !== undefined
          ? (() => {
              const totalIn = summary.usage.inputTokens;
              const totalCached = Math.min(summary.usage.cachedInputTokens, totalIn);
              const lastIn = summary.lastRequestUsage?.inputTokens ?? 0;
              const lastCached = Math.min(summary.lastRequestUsage?.cachedInputTokens ?? 0, lastIn);
              const pair = totalIn > 0
                ? ` ${lastIn > 0 ? `${Math.round((lastCached / lastIn) * 100)}%` : '-'}/${Math.round((totalCached / totalIn) * 100)}%`
                : '';
              return ` (cached ${summary.usage.cachedInputTokens.toLocaleString('en-US')}${pair})`;
            })()
          : '';
        const costText = summary.estimatedCost !== null ? `$${summary.estimatedCost.toFixed(4)}` : '-';
        const minionsCount = runtime.list().length;
        const sec = (summary.elapsedMs / 1000).toFixed(1);
        stdout.write(
          `\nSummary: ${finalStatus} | ${sec}s | ${summary.modelRequests} reqs | ${summary.toolCalls} tools | ${summary.usage.totalTokens.toLocaleString('en-US')} tokens${cached} | cost ${costText} | ${minionsCount} minion${minionsCount === 1 ? '' : 's'}\n`
          + `Log: ${logPathOverride ?? runLogPath}\n`
          + `State: ${stateDirectory}\n`,
        );
      }
    }
  } finally {
    await pluginRegistry.dispose();
  }
}

function isCliDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) return true;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isCliDirectEntry()) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => { stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; });
}
