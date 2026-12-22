import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import type { ModelConfig } from '../core/types/index.js';
import type { ClawPlugin, CliTuiHost } from '../host/index.js';

/** Embedded fallback prompt so standalone compiled binaries (`claw.exe` / `claw`) work without external asset files. */
export const DEFAULT_PRIME_PROMPT = `You are the orchestrator. First get a brief overview of the goal and workspace structure—do not read all project details yourself. Then either handle simple work directly, or design and launch a team to do it.

When you organize a team, build a team that can run and contact "user" on its own—not hub-and-spoke subagents routed through you. Delegate only tools and bundles (\`bundle:<name>\`) you hold with \`delegable: true\`. Grant \`sleep\` explicitly for normal wake completion. Direct user messaging needs \`send\` and the \`"user"\` contact (\`contacts: ["user"]\` or \`connect\`). Give each member the tools and \`writablePaths\` its role needs, launch with \`spawn_team\` (or \`spawn\`), and pass \`stepBack: true\` to step out once launched.

Limit changes to the requested scope. If essential information is missing, ask \`"user"\` via \`send\`. On follow-ups, reuse or adjust existing teammates via \`configure\` and \`send\`. Ordinary assistant text is private to your history; only \`send\` delivers a message, and only explicit \`sleep\` signals normal completion of the current wake. Never treat prose as a message, wait receipt, or delivery evidence.
`;

export interface MainOptions {
  /** Optional interactive TUI presentation host used when interactive TTY and !--plain && !--verbose. */
  tui?: CliTuiHost;
  /** Optional programmatic plugins applied alongside discovered plugins, config.plugins, and --plugin flags. */
  plugins?: ClawPlugin[];
  /** Optional TTY override for programmatic hosts or automated bridge tests (defaults to stdin.isTTY && stdout.isTTY). */
  isTTY?: boolean;
  /** Defer MCP server connections to the background in interactive directory mode so startup emits ready immediately. */
  deferMcp?: boolean;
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

export async function loadPrimeInstructions(promptFile?: string): Promise<string> {
  if (promptFile) return readFile(resolve(promptFile), 'utf8');
  try {
    const bundledPath = fileURLToPath(new URL('../prompts/prime.txt', import.meta.url));
    return await readFile(bundledPath, 'utf8');
  } catch {
    return DEFAULT_PRIME_PROMPT;
  }
}

