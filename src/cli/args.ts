import { resolve } from 'node:path';

export type CliMode = 'run' | 'resume' | 'watch' | 'trace' | 'update';
export type CliCharset = 'ascii' | 'unicode';
export type DumpPanel = 'chat' | 'tree' | 'stats' | 'diff' | 'receipt' | 'inline';

export interface ParsedCliArgs {
  mode: CliMode;
  configPath?: string;
  modelProfile?: string;
  workspace: string;
  snapshotMode?: string;
  maxTokensOverride?: number;
  logPathOverride?: string;
  htmlPath?: string;
  skinArg?: string;
  avatarOverride?: string;
  charsetOverride?: CliCharset;
  noBell: boolean;
  watchSpeed?: number;
  dumpPanel?: DumpPanel;
  dashboard: boolean;
  verbose: boolean;
  plain: boolean;
  checkOnly: boolean;
  force: boolean;
  pluginPaths: string[];
  attachPaths: string[];
  positional: string[];
}

const VALUE_OPTIONS = new Set([
  '--config', '--model', '--workspace', '--snapshot', '--max-tokens', '--log', '--html', '--plugin', '--attach',
  '--skin', '--avatar', '--speed', '--dump',
]);

/** Parse the CLI grammar without performing I/O or starting a runtime. */
export function parseCliArgs(args: string[], cwd = process.cwd()): ParsedCliArgs {
  const mode: CliMode = args[0] === 'trace'
    ? 'trace'
    : args[0] === 'watch'
      ? 'watch'
      : args[0] === 'resume'
        ? 'resume'
        : args[0] === 'update'
          ? 'update'
          : 'run';
  const rawArgs = mode === 'run' ? args : args.slice(1);
  const parsed: ParsedCliArgs = {
    mode,
    workspace: cwd,
    noBell: false,
    dashboard: false,
    verbose: false,
    plain: false,
    checkOnly: false,
    force: false,
    pluginPaths: [],
    attachPaths: [],
    positional: [],
  };
  let optionsEnded = false;
  for (let index = 0; index < rawArgs.length; index++) {
    const arg = rawArgs[index]!;
    if (optionsEnded) { parsed.positional.push(arg); continue; }
    if (arg === '--') { optionsEnded = true; continue; }
    if (arg === '--verbose') { parsed.verbose = true; continue; }
    if (arg === '--plain') { parsed.plain = true; continue; }
    if (arg === '--ascii') { parsed.charsetOverride = 'ascii'; continue; }
    if (arg === '--unicode') { parsed.charsetOverride = 'unicode'; continue; }
    if (arg === '--no-bell') { parsed.noBell = true; continue; }
    if (arg === '--dashboard') { parsed.dashboard = true; continue; }
    if (arg === '--check') { parsed.checkOnly = true; continue; }
    if (arg === '--force') { parsed.force = true; continue; }
    if (arg.startsWith('--verbose=')) {
      const flag = arg.slice('--verbose='.length);
      if (flag === 'true' || flag === '1') { parsed.verbose = true; continue; }
      if (flag === 'false' || flag === '0') { parsed.verbose = false; continue; }
      throw new Error('--verbose accepts true or false');
    }
    if (arg.startsWith('--plain=')) {
      const flag = arg.slice('--plain='.length);
      if (flag === 'true' || flag === '1') { parsed.plain = true; continue; }
      if (flag === 'false' || flag === '0') { parsed.plain = false; continue; }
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
      switch (optName) {
        case '--config': parsed.configPath = value; break;
        case '--model': parsed.modelProfile = value.trim(); break;
        case '--workspace': parsed.workspace = resolve(value); break;
        case '--snapshot': parsed.snapshotMode = value.trim(); break;
        case '--log': parsed.logPathOverride = resolve(value); break;
        case '--html': parsed.htmlPath = resolve(value); break;
        case '--plugin': parsed.pluginPaths.push(value); break;
        case '--attach': parsed.attachPaths.push(value); break;
        case '--skin': parsed.skinArg = value.trim(); break;
        case '--avatar': parsed.avatarOverride = value.trim(); break;
        case '--speed': parsed.watchSpeed = Math.max(0.1, Number(value) || 1); break;
        case '--dump':
          if (!['chat', 'tree', 'stats', 'diff', 'receipt', 'inline'].includes(value)) {
            throw new Error('--dump must be inline, chat, tree, stats, diff, or receipt');
          }
          parsed.dumpPanel = value as DumpPanel;
          break;
        case '--max-tokens': {
          const parsedValue = Number(value);
          if (!Number.isSafeInteger(parsedValue) || parsedValue < 0) throw new Error('--max-tokens must be a nonnegative integer (0 = unlimited)');
          parsed.maxTokensOverride = parsedValue;
          break;
        }
      }
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    parsed.positional.push(arg);
  }
  return parsed;
}

export function hasHelpOrVersion(args: string[]): 'help' | 'version' | undefined {
  const end = args.indexOf('--');
  const beforeDash = end >= 0 ? args.slice(0, end) : args;
  if (beforeDash.includes('--help') || beforeDash.includes('-h')) return 'help';
  if (beforeDash.includes('--version') || beforeDash.includes('-v')) return 'version';
  return undefined;
}

export const CLI_HELP = `ClawMinions — dynamic minion teams (Node.js 22+)

Usage: clawminions [options] [--] ["goal"]
       clawminions resume [runDir|state.json|latest] [options] [--] ["answer or follow-up"]
       clawminions watch [runDir|latest|mock] [--workspace path] [--skin reef|pink|yellow|green|path] [--avatar preset] [--dashboard] [--ascii|--unicode] [--speed N]
       clawminions trace [runDir|latest] [--workspace path] [--html report.html]
       clawminions update [--check] [--force]

Use --help for command help. Run with no goal in a TTY to enter interactive standby.
`;
