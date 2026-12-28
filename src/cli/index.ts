#!/usr/bin/env node
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stderr, stdin, stdout } from 'node:process';
import type { AttachmentRef } from '../core/types/index.js';
import type { ClawPlugin, CliRuntimeBridge } from '../host/index.js';
import { analyzeRun, openBackend, renderTraceHtml, renderTraceText, resolveRunDirectory } from '../backend/index.js';
import { APP_VERSION } from '../shared/update.js';
import { launchCliTui, loadUserSkinConfig, watchRunTui } from '../tui/index.js';
import { hasHelpOrVersion, parseCliArgs } from './args.js';
import { help } from './help.js';
import { runHeadlessCli } from './headless-runner.js';
import { runCliUpdate } from './update.js';

export { DEFAULT_PRIME_PROMPT, buildModelHints, loadDotEnvFile } from '../backend/index.js';
export { analyzeRun, renderTraceHtml, renderTraceText, resolveRunDirectory };

export interface MainOptions {
  /** Custom hosts may release terminal resources on cancellation if initial submission fails. */
  tui?: (bridge: CliRuntimeBridge, signal?: AbortSignal) => Promise<void>;
  /** Programmatic plugins applied alongside discovered and explicit plugins. */
  plugins?: ClawPlugin[];
  /** TTY override for programmatic presentation hosts. */
  isTTY?: boolean;
  /** Connect MCP in the background so interactive directory mode can emit ready immediately. */
  deferMcp?: boolean;
}

const CLI_VERSION = APP_VERSION;

export async function main(args = process.argv.slice(2), mainOptions: MainOptions = {}): Promise<number> {
  const earlyExit = hasHelpOrVersion(args);
  if (earlyExit === 'help') { stdout.write(help); return 0; }
  if (earlyExit === 'version') { stdout.write(`clawminions v${CLI_VERSION}\n`); return 0; }

  const parsed = parseCliArgs(args);
  const {
    mode,
    configPath: explicitConfigPath,
    modelProfile: requestedModelProfile,
    workspace,
    snapshotMode,
    maxTokensOverride,
    logPathOverride,
    htmlPath,
    skinArg,
    avatarOverride,
    charsetOverride,
    noBell,
    watchSpeed,
    dumpPanel,
    dashboard,
    verbose,
    plain,
    checkOnly,
    force,
    pluginPaths: cliPluginPaths,
    attachPaths: cliAttachPaths,
    positional,
  } = parsed;

  if (mode === 'update') {
    return runCliUpdate({ checkOnly, force });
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

  if (mode === 'run' && !goal && cliAttachPaths.length === 0 && !useTui) {
    stdout.write(help);
    return 1;
  }
  if (mode === 'resume' && !resumeTarget) {
    throw new Error('resume requires a run directory, state.json path, or "latest"');
  }

  const standby = useTui && mode === 'run' && !goal && !cliAttachPaths.length;
  const backend = await openBackend({
    workspace,
    configPath: explicitConfigPath,
    model: requestedModelProfile,
    maxTokens: maxTokensOverride,
    snapshot: snapshotMode,
    pluginPaths: cliPluginPaths,
    plugins: mainOptions.plugins,
    logPath: logPathOverride,
    onLogLine: verbose ? line => { stderr.write(line); } : undefined,
    deferPreflight: standby,
    deferMcp: useTui && mainOptions.deferMcp,
    bufferInitialEvents: useTui,
  });
  try {
    const { bridge } = backend;
    const initialAttachments: AttachmentRef[] = [];
    for (const raw of cliAttachPaths) {
      const path = isAbsolutePathOrUri(raw) ? raw : resolve(raw);
      initialAttachments.push(await bridge.stageAttachment!({ path }));
    }
    if (logPathOverride) mkdirSync(dirname(logPathOverride), { recursive: true });
    if (!useTui) {
      const run = await backend.prepareInitialRun(resumeTarget);
      let effectiveGoal = goal;
      const skill = !resumeTarget && /^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(goal);
      if (skill && bridge.getResourceStatus!().skills.some(s => s.enabled && s.name.toLowerCase() === skill[1]!.toLowerCase())) {
        effectiveGoal = await bridge.expandSkillCommand!(skill[1]!, skill[2]);
      }
      return await runHeadlessCli({ run, goal: effectiveGoal, initialAttachments, isInteractive, logPathOverride });
    }

    const cliSkinOverrides = (skinArg || avatarOverride || charsetOverride || noBell || dashboard)
      ? await loadUserSkinConfig({
        workspace,
        skinArg,
        avatarOverride,
        charsetOverride,
        noBell,
        ...(dashboard ? { layout: 'dashboard' as const } : {}),
      })
      : undefined;

    const initial = standby ? undefined : await backend.prepareInitialRun(resumeTarget);
    const submit = async () => {
      if (!initial) return;
      const awaitingInput = !goal && !initialAttachments.length
        && (initial.status === 'waiting' || initial.status === 'completed');
      if (!awaitingInput) await initial.submit(goal, initialAttachments);
    };
    if (mainOptions.tui) {
      const host = new AbortController();
      try {
        // Subscribe first, but observe both failures immediately, including during async host startup.
        await Promise.all([mainOptions.tui(bridge, host.signal), submit()]);
      } catch (error) {
        host.abort(error);
        // The outer finally drains submissions, stops live drives and disposes plugin hosts.
        throw error;
      }
    } else {
      // Built-in and plugin hosts can own stdin without an external close method. Wait only
      // for acceptance; bufferInitialEvents preserves frame zero until the host subscribes.
      await submit();
      if (backend.pluginHost) await backend.pluginHost(bridge);
      else await launchCliTui(bridge, cliSkinOverrides);
    }
    await backend.close('Interrupted by user');
    const status = backend.status;
    return status === 'completed' ? 0 : status === 'waiting' || status === 'stopped' ? 2 : 1;
  } finally {
    await backend.close('CLI shutdown');
  }
}

function isAbsolutePathOrUri(input: string): boolean {
  const trimmed = input.trim();
  return trimmed.startsWith('attachment://') || resolve(trimmed) === trimmed || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/');
}

function isCliDirectEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const selfPath = fileURLToPath(import.meta.url);
  try {
    const resolvedEntry = existsSync(entry) ? realpathSync(entry) : resolve(entry);
    const resolvedSelf = existsSync(selfPath) ? realpathSync(selfPath) : resolve(selfPath);
    return resolvedEntry === resolvedSelf || pathToFileURL(resolvedEntry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isCliDirectEntry()) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    stderr.write(`ClawMinions: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
