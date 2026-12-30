import { isRecord } from '../shared/guards.js';

export function normalizeGoal(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
}

export function normalizePreview(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 160);
  return cleaned || undefined;
}

export function normalizeIso(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

export function statePreview(state?: Record<string, unknown>): string | undefined {
  const messages = state?.userMessages;
  const last = Array.isArray(messages) ? messages.at(-1) : undefined;
  return normalizePreview(state?.output)
    ?? normalizePreview(isRecord(last) ? last.content : undefined)
    ?? normalizePreview(state?.question);
}

/** State may be per-continuation, while a resumed ledger can also include prior usage. */
export function runTotalTokens(stateUsage: unknown, summary?: { usage?: unknown; cumulativeUsage?: unknown }, recorded?: unknown): number {
  const fromUsage = (usage: unknown) => isRecord(usage) ? usage.totalTokens : undefined;
  const values = [recorded, fromUsage(stateUsage), fromUsage(summary?.usage), fromUsage(summary?.cumulativeUsage)];
  return Math.max(0, ...values.filter((n): n is number => typeof n === 'number' && Number.isFinite(n)));
}
