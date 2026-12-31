import { useCallback, useRef, useState, type RefObject, type SetStateAction } from 'react';
import { transport } from '../../bridge/transport';
import type { RecentRunSummary } from '../../bridge/types';

/** Local /resume suggestions, separate from the paginated cross-workspace rail. */
export function useRecentRuns(activeWorkspaceKey: RefObject<string>) {
  const [recentRuns, updateRuns] = useState<RecentRunSummary[]>([]);
  const revision = useRef(0);

  // Ready payloads, live pushes and deletions supersede any outstanding refresh.
  const setRecentRuns = useCallback((next: SetStateAction<RecentRunSummary[]>) => {
    revision.current++;
    updateRuns(next);
  }, []);

  const refreshRecentRuns = useCallback(async () => {
    const request = ++revision.current;
    const workspaceKey = activeWorkspaceKey.current;
    try {
      const runs = await transport.listRecentRuns({ workspaceKey: workspaceKey || undefined });
      if (request === revision.current && workspaceKey === activeWorkspaceKey.current) updateRuns(runs);
    } catch { /* Keep the last successful list. */ }
  }, [activeWorkspaceKey]);

  return { recentRuns, setRecentRuns, refreshRecentRuns };
}
