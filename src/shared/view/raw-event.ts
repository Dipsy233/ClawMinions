export interface RawUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  reasoningTokens?: number;
}

export interface RawEvent {
  type: string;
  timestamp?: string;
  runId?: string;
  seq?: number;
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
  cacheWriteCostPerMillion?: number;
  outputCostPerMillion?: number;
}

export type Prices = Record<string, ModelPrice>;

export function hasModelPrice(price?: ModelPrice): price is ModelPrice & { inputCostPerMillion: number; outputCostPerMillion: number } {
  return typeof price?.inputCostPerMillion === 'number'
    && Number.isFinite(price.inputCostPerMillion)
    && price.inputCostPerMillion >= 0
    && typeof price?.outputCostPerMillion === 'number'
    && Number.isFinite(price.outputCostPerMillion)
    && price.outputCostPerMillion >= 0;
}

export function hasCachedPrice(
  price?: ModelPrice,
): price is ModelPrice & { inputCostPerMillion: number; outputCostPerMillion: number; cachedInputCostPerMillion: number } {
  return hasModelPrice(price)
    && typeof price.cachedInputCostPerMillion === 'number'
    && Number.isFinite(price.cachedInputCostPerMillion)
    && price.cachedInputCostPerMillion >= 0;
}
