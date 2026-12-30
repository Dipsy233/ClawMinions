export interface RecentRunSummary {
  runId: string;
  directory: string;
  status: string;
  goal: string;
  createdAt?: string;
  updatedAt: string;
  totalTokens: number;
  minions?: number;
  lastPreview?: string;
}

export interface ListRecentRunsOptions {
  limit?: number;
  offset?: number;
  query?: string;
}
