import { stderr, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { AttachmentRef, JsonObject, RuntimeResult } from '../core/types/index.js';
import { formatSkillUserPrompt } from '../capabilities/skills/index.js';
import { loadPrimeInstructions } from './prompt.js';
import type { ResourceCoordinator } from './resource-coordinator.js';
import type { LiveSession } from './session-types.js';
import { formatRunSummary } from './summary.js';

export interface RunHeadlessOptions {
  goal: string;
  initialAttachments?: AttachmentRef[];
  hydratedState?: JsonObject;
  resumedFromRunId?: string;
  resumedDirectory?: string;
  maxTokensOverride?: number;
  logPathOverride?: string;
  isInteractive: boolean;
  verbose: boolean;
  resources: ResourceCoordinator;
  initRunSession: (
    hydrateFrom?: JsonObject,
    resumedFrom?: string,
    resumeTarget?: { directory: string; runId: string },
    options?: { detached?: boolean },
  ) => Promise<LiveSession>;
}

/**
 * Execute a single non-TUI CLI run (`--plain`, `--verbose`, piped stdin/stdout, or `resume`),
 * streaming user questions to readline when interactive and returning the process exit code.
 */
export async function runHeadlessCli(options: RunHeadlessOptions): Promise<number> {
  const {
    goal,
    initialAttachments,
    hydratedState,
    resumedFromRunId,
    resumedDirectory,
    maxTokensOverride,
    logPathOverride,
    isInteractive,
    verbose,
    resources,
    initRunSession,
  } = options;

  const resumePointer = hydratedState && resumedDirectory && resumedFromRunId
    ? { directory: resumedDirectory, runId: resumedFromRunId }
    : undefined;
  const initialized = await initRunSession(hydratedState, resumedFromRunId, resumePointer);
  const activeRuntime = initialized.runtime;
  const activeTelemetry = initialized.telemetry;

  const onInterrupt = (): void => {
    activeRuntime.stop('Interrupted by user');
  };
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);

  try {
    let result: RuntimeResult;
    if (hydratedState) {
      let resumeInput: string | undefined = goal || undefined;
      if (hydratedState.status === 'waiting' && !resumeInput && !initialAttachments?.length) {
        if (!isInteractive) {
          throw new Error('Resuming a waiting run requires an answer argument in non-interactive mode');
        }
        const q = typeof hydratedState.question === 'string' ? hydratedState.question : 'Please answer the pending question:';
        stdout.write(`\n[Question] ${q}\n`);
        resumeInput = await promptUser('> ');
      }
      result = await activeRuntime.continueRun(resumeInput, {
        ...(maxTokensOverride === undefined ? {} : { maxTokens: maxTokensOverride }),
        ...(resources.activeLimitsConfig.limits?.maxTurns !== undefined
          ? { maxTurns: resources.activeLimitsConfig.limits.maxTurns }
          : {}),
        resumedFrom: resumedFromRunId,
        ...(initialAttachments?.length ? { attachments: initialAttachments } : {}),
      });
    } else {
      let effectiveGoal = goal || (initialAttachments?.length ? '[Attached image]' : '');
      const skillPrefix = /^\/([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(goal);
      if (skillPrefix) {
        const [, sName, sTask] = skillPrefix;
        const match = resources.currentSkills.find(s => s.enabled && s.name.toLowerCase() === sName!.toLowerCase());
        if (match) {
          effectiveGoal = await formatSkillUserPrompt(match, sTask);
        }
      }
      const instructions = await loadPrimeInstructions(resources.config.promptFile);
      const initialGrants = resources.buildInitialGrants(initialized.capabilities);
      await activeRuntime.start({
        name: 'orchestrator',
        instructions,
        model: resources.config.defaultModel,
        capabilities: initialGrants,
        initialMessage: effectiveGoal,
      }, initialAttachments?.length ? { attachments: initialAttachments } : undefined);
      result = await activeRuntime.run();
    }

    while (result.status === 'waiting' && isInteractive) {
      stdout.write(`\n[Question] ${result.question}\n`);
      const answer = await promptUser('> ');
      if (!answer.trim()) {
        activeRuntime.stop('Empty answer');
        break;
      }
      result = await activeRuntime.resume(answer);
    }

    const summary = await activeTelemetry.finish();
    if (result.status === 'completed') {
      stdout.write(`\n${result.output ?? ''}\n`);
    } else if (result.status === 'waiting') {
      stderr.write(`Waiting for user input; resume with: clawminions resume "${initialized.stateDirectory}" "<answer>"\n`);
    } else {
      stdout.write(`\n${result.output ?? result.reason ?? result.status}\n`);
    }
    stdout.write(formatRunSummary({
      summary,
      finalStatus: result.status,
      logPath: logPathOverride ?? initialized.runLogPath,
      stateDirectory: initialized.stateDirectory,
      minionsCount: activeRuntime.list().length,
    }));
    return result.status === 'completed' ? 0 : 2;
  } finally {
    process.off('SIGINT', onInterrupt);
    process.off('SIGTERM', onInterrupt);
  }
}

async function promptUser(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}
