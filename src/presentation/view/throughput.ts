import type { RunStatus, RunView } from './view-model.js';

export const TEAM_TPS_WINDOW_MS = 10_000;

/** Track elapsed run time, excluding user questions, stopped runs and gaps between rounds. */
export function updateThroughputClock(
  v: RunView, eventType: string, at: number, previousStatus: RunStatus, previousAt: number,
): void {
  const rate = v.throughput;
  const restarting = eventType === 'runtime.start';
  if (rate.activeSince !== undefined && (v.status !== 'running' || restarting)) {
    // An unclosed historical run must not include process downtime when resumed.
    const end = restarting ? previousAt : at;
    rate.activeMs += Math.max(0, end - rate.activeSince);
    rate.activeSince = undefined;
  }
  if (v.status === 'running' && (previousStatus !== 'running' || restarting)) {
    rate.activeSince = at;
    rate.windowSince = at;
    rate.streamingSeen = false;
    rate.samples = [];
  }
}

const WIDE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

/** Language-aware display estimate, independent of how a provider splits its chunks. */
function estimateOutputTokens(text: string): number {
  let tokens = 0;
  for (const char of text) {
    // CJK commonly occupies about one token per character; Latin/code about four characters.
    tokens += WIDE_CHAR.test(char) ? 1 : 0.25;
  }
  return tokens;
}

export function recordOutputDelta(v: RunView, at: number, text: string): void {
  if (!text || v.status !== 'running') return;
  const rate = v.throughput;
  rate.streamingSeen = true;
  const cutoff = at - TEAM_TPS_WINDOW_MS;
  rate.samples = rate.samples.filter(sample => sample.at > cutoff);
  const tokens = estimateOutputTokens(text);
  const last = rate.samples[rate.samples.length - 1];
  if (last?.at === at) last.tokens += tokens;
  else rate.samples.push({ at, tokens });
}

export interface TeamThroughput {
  /** Estimated output tokens/sec over the same trailing window for the whole team. */
  realtimeTps?: number;
  /** Confirmed provider output tokens / accumulated running seconds. */
  averageTps?: number;
  activeMs: number;
}

export function getTeamThroughput(v: RunView, now = Date.now()): TeamThroughput {
  const rate = v.throughput;
  now = Math.max(now, v.lastAt);
  const activeMs = rate.activeMs + (rate.activeSince === undefined ? 0 : Math.max(0, now - rate.activeSince));
  const output = Object.values(v.members).reduce((sum, member) => sum + member.usage.output, 0);
  const averageTps = activeMs > 0 ? output / (activeMs / 1000) : undefined;
  if (v.status !== 'running') return { realtimeTps: v.lastAt > 0 ? 0 : undefined, averageTps, activeMs };
  if (!rate.streamingSeen || rate.windowSince === undefined) return { averageTps, activeMs };
  const windowMs = Math.min(TEAM_TPS_WINDOW_MS, Math.max(0, now - rate.windowSince));
  const cutoff = now - TEAM_TPS_WINDOW_MS;
  const tokens = rate.samples.reduce((sum, sample) => sum + (sample.at > cutoff && sample.at <= now ? sample.tokens : 0), 0);
  return { realtimeTps: windowMs > 0 ? tokens / (windowMs / 1000) : undefined, averageTps, activeMs };
}
