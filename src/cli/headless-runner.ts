import { stderr, stdout } from 'node:process';
import { createInterface } from 'node:readline/promises';
import type { AttachmentRef } from '../core/types/index.js';
import type { BackendTurn, PreparedRun } from '../backend/index.js';
import { attachmentBody } from '../presentation/view/index.js';
import { formatRunSummary } from './summary.js';

export interface RunHeadlessOptions {
  goal: string;
  initialAttachments?: AttachmentRef[];
  logPathOverride?: string;
  isInteractive: boolean;
  run: PreparedRun;
}

function printNewMessages(run: PreparedRun, result: Awaited<BackendTurn['completion']>): void {
  // Programmatic runners may explicitly complete without mailbox sends.
  if (result.status === 'completed' && result.output && !result.messages.length && !run.hasUserMessages) {
    stdout.write(`\n${result.output}\n`);
  }
  for (const message of result.messages) {
    const text = attachmentBody(message.content, message.attachments);
    stdout.write(text ? `\n${text}\n` : '\n');
    for (const att of message.attachments ?? []) {
      const type = att.mime === 'text/plain' ? 'text' : 'image';
      stdout.write(`[${type}: ${att.uri}]\n`);
    }
  }
}

/** Terminal I/O only; the backend owns acceptance, execution, message deltas and ledger finalization. */
export async function runHeadlessCli(options: RunHeadlessOptions): Promise<number> {
  const { goal, initialAttachments, logPathOverride, isInteractive, run } = options;
  const onInterrupt = (): void => run.stop('Interrupted by user');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onInterrupt);
  try {
    let input = goal;
    if (run.status === 'waiting' && !input && !initialAttachments?.length) {
      if (!isInteractive) {
        throw new Error('Resuming a waiting run requires an answer argument in non-interactive mode');
      }
      stdout.write(`\n[Question] ${run.question ?? 'Please answer the pending question:'}\n`);
      input = await promptUser('> ');
    }
    let result = await (await run.submit(input, initialAttachments)).completion;
    printNewMessages(run, result);
    while (result.status === 'waiting' && isInteractive) {
      stdout.write(`\n[Question] ${result.question}\n`);
      const answer = await promptUser('> ');
      if (!answer.trim()) {
        run.stop('Empty answer');
        result = await run.settle().completion;
        break;
      }
      result = await (await run.answer(answer)).completion;
      printNewMessages(run, result);
    }

    const receipt = run.summary();
    if (result.status === 'waiting') {
      if (result.question) stdout.write(`\n[Question] ${result.question}\n`);
      stderr.write(`Waiting for user input; resume with: clawminions resume "${receipt.stateDirectory}" "<answer>"\n`);
    } else if (result.status === 'stopped') {
      stdout.write(`\n${result.reason ?? result.status}\n`);
    }
    stdout.write(formatRunSummary({
      ...receipt,
      finalStatus: result.status,
      logPath: logPathOverride ?? receipt.logPath,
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
