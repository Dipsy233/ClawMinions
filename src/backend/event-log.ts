export function formatEventLine(event: { timestamp?: string; type: string; minionId?: string; durationMs?: number; usage?: { totalTokens: number; cachedInputTokens?: number }; data?: Record<string, unknown> }): string {
  const actor = event.minionId ? ` ${event.minionId}` : '';
  if (event.type === 'model.complete') {
    const step = event.data?.step !== undefined ? ` step=${event.data.step}` : '';
    const tokens = event.usage ? ` tokens=${event.usage.totalTokens}` : '';
    const cached = event.usage?.cachedInputTokens ? ` cached=${event.usage.cachedInputTokens}` : '';
    const sec = event.durationMs !== undefined ? ` (${(event.durationMs / 1000).toFixed(1)}s)` : '';
    return `[${event.type}]${actor}${step}${tokens}${cached}${sec}\n`;
  }
  if (event.type === 'tool.complete') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}\n`;
  if (event.type === 'tool.error') return `[${event.type}]${actor} ${String(event.data?.name ?? '')}: ${String(event.data?.error ?? '').slice(0, 160)}\n`;
  if (event.type === 'user.question') return `[${event.type}]${actor} ${String(event.data?.question ?? '').replace(/\s+/g, ' ').slice(0, 160)}\n`;
  if (event.type === 'user.message') return `[${event.type}]${actor} ${String(event.data?.content ?? '').replace(/\s+/g, ' ').slice(0, 160)}\n`;
  return `[${event.type}]${actor}\n`;
};

