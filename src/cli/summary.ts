import type { LedgerSummary } from '../adapters/telemetry/index.js';

export function formatRunSummary(options: {
  summary: LedgerSummary;
  finalStatus: string;
  logPath: string;
  stateDirectory: string;
  minionsCount: number;
}): string {
  const { summary, finalStatus, logPath, stateDirectory, minionsCount } = options;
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
const cumulativeTag = summary.cumulativeUsage
  ? ` [cumulative ${summary.cumulativeUsage.totalTokens.toLocaleString('en-US')}]`
  : '';
const costText = summary.estimatedCost !== null ? `$${summary.estimatedCost.toFixed(4)}` : '-';
const sec = (summary.elapsedMs / 1000).toFixed(1);
return (
  `\nSummary: ${finalStatus} | ${sec}s | ${summary.modelRequests} reqs | ${summary.toolCalls} tools | ${summary.usage.totalTokens.toLocaleString('en-US')} tokens${cached}${cumulativeTag} | cost ${costText} | ${minionsCount} minion${minionsCount === 1 ? '' : 's'}\n`
  + `Log: ${logPath}\n`
  + `State: ${stateDirectory}\n`
  );

}
