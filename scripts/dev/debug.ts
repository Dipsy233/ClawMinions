import { Console } from 'node:console';
import { parseArgs } from 'node:util';
import { redactSecrets } from '../../src/adapters/llm/index.js';
import { openDebugSession, type DebugEvent } from '../../src/debug/index.js';

const usage = `Usage: npm run -s debug -- [options] "goal"
       npm run -s debug -- [options] --resume <runId|latest> ["input"]

  --workspace <path>   Workspace (default: current directory)
  --config <path>      Use a single config instead of directory discovery
  --model <profile>    Select a model profile in directory mode
  --max-tokens <n>     Token budget (0 = unlimited)
  --events             Emit event metadata as JSON lines before the result
  -h, --help           Show help without opening the backend

Uses real models, tools and workspace files. Exit: 0 completed, 2 waiting/stopped, 1 error.
`;

function printEvent(event: DebugEvent): void {
  if (event.ephemeral) return;
  const { type, runId, seq, timestamp, minionId, durationMs } = event;
  const tool = type.startsWith('tool.') && typeof event.data?.name === 'string' ? event.data.name : undefined;
  // Never stream prompts, tool arguments, model text or raw provider responses here.
  process.stdout.write(`${JSON.stringify({ type, runId, seq, timestamp, minionId, durationMs, tool })}\n`);
}

async function debug(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      workspace: { type: 'string' }, config: { type: 'string' }, model: { type: 'string' },
      resume: { type: 'string' }, 'max-tokens': { type: 'string' },
      events: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(usage);
    return;
  }
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string' && !value.trim()) throw new Error(`--${key} must not be empty`);
  }
  const tokens = values['max-tokens'];
  const maxTokens = tokens === undefined ? undefined : Number(tokens);
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens < 0)) {
    throw new Error('--max-tokens must be a nonnegative integer');
  }
  const input = positionals.join(' ');
  if (!values.resume && !input.trim()) throw new Error('Provide a goal or --resume <runId>. See --help.');

  const session = await openDebugSession({
    workspace: values.workspace ?? process.cwd(), configPath: values.config, model: values.model, maxTokens,
  });
  const interrupt = () => session.stop();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  let result;
  try {
    if (values.events) session.onEvent(printEvent);
    result = values.resume ? await session.resume(values.resume, input) : await session.run(input);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await session.close();
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = result.status === 'completed' ? 0 : 2;
}

// Reserve stdout for the protocol, even when a loaded plugin uses console.log.
const originalConsole = globalThis.console;
try {
  globalThis.console = new Console(process.stderr);
  await debug();
} catch (error) {
  // JSON syntax errors can include excerpts from a malformed configuration or state file.
  const message = error instanceof SyntaxError ? 'Invalid JSON or syntax in configuration or run data'
    : error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ error: redactSecrets(message) })}\n`);
  process.exitCode = 1;
} finally {
  globalThis.console = originalConsole;
}
