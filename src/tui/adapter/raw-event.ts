export interface RawUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface RawEvent {
  type: string;
  timestamp?: string;
  runId?: string;
  minionId?: string;
  model?: string;
  durationMs?: number;
  usage?: RawUsage;
  data?: Record<string, unknown>;
}

export interface ModelPrice {
  description?: string;
  inputCostPerMillion?: number;
  cachedInputCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export type Prices = Record<string, ModelPrice>;
