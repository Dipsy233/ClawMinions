import { queryRunsIndex } from './index-store.js';
import type { ListRecentRunsOptions, RecentRunSummary } from './types.js';

/**
 * List recent `.clawminions/runs/<runId>` entries (with legacy `.claw/runs` fallback) ordered by `updatedAt` desc.
 * Uses `<workspace>/.clawminions/runs-index.json` when available and rebuilds/reconciles from `meta.json` automatically.
 */
export async function listRecentRuns(
  workspace: string,
  options?: number | ListRecentRunsOptions,
): Promise<RecentRunSummary[]> {
  return queryRunsIndex(workspace, options);
}
