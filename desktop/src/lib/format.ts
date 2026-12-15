import { buildWords, tr } from '@claw-tui/i18n/words';
import {
  isMemberCostKnown,
  isRunCostKnown,
  type Member,
  type Phrase,
  type RunView,
} from '@claw-tui/model/view-model';
import { rootId } from '@claw-tui/adapter/reduce';

const WORDS = buildWords('zh', 'plain');

export const SPIN_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function fmtRelTime(at: number, startedAt: number): string {
  if (!at || !startedAt) return '00:00';
  return fmtElapsed(Math.max(0, at - startedAt));
}

export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function fmtCost(cost: number, known: boolean): string {
  if (!known) return '未设置';
  if (cost < 0.005) return '≈ $0.00';
  return `≈ $${cost.toFixed(2)}`;
}

export function fmtMemberCost(view: RunView, m: Member): string {
  return fmtCost(m.cost, isMemberCostKnown(view, m));
}

export function fmtRunCost(view: RunView): string {
  return fmtCost(view.cost, isRunCostKnown(view));
}

export function fmtCacheHit(view: RunView): string {
  let totalIn = 0;
  let totalCached = 0;
  let anyReported = false;
  for (const m of Object.values(view.members)) {
    totalIn += m.usage.input;
    totalCached += m.usage.cached;
    if (m.usage.cacheReported) anyReported = true;
  }
  if (!anyReported || totalIn <= 0) return '-';
  const overall = Math.round((Math.min(totalCached, totalIn) / totalIn) * 100);
  if (view.lastCacheHit && view.lastCacheHit.input > 0) {
    const latest = Math.round((Math.min(view.lastCacheHit.cached, view.lastCacheHit.input) / view.lastCacheHit.input) * 100);
    return `${latest}% / ${overall}%`;
  }
  return `${overall}%`;
}

export function actorLabel(view: RunView, id: string | undefined): string {
  if (!id) return '?';
  if (id === 'user' || id === 'you') return '你';
  if (id === 'system') return '系统';
  if (id === rootId(view)) return '总包';
  return view.members[id]?.name ?? id;
}

export function renderPhrase(view: RunView, p?: Phrase, fallback = ''): string {
  if (!p) return fallback;
  return tr(WORDS, p.k, p.a ?? {}, (id: string) => actorLabel(view, id));
}

export function memberStatusText(view: RunView, m: Member): string {
  if (m.status === 'running' && m.liveThink) {
    return `思考中：${m.liveThink}`;
  }
  if (m.activity) return renderPhrase(view, m.activity);
  const rId = rootId(view);
  if (m.id === rId && m.stepBack && m.status === 'idle') return '空闲 · 团队干活中';
  switch (m.status) {
    case 'running':
      return '思考中…';
    case 'queued':
      return '排队中…';
    case 'waiting':
      return m.waitState ? `等待 ${m.waitState.waitingFor.length} 人` : '等你回复';
    case 'retry':
      return '重试中…';
    case 'done':
      return '已完成';
    case 'failed':
      return m.lastError ? `失败：${m.lastError.slice(0, 40)}` : '失败';
    case 'retired':
      return '已移除';
    default:
      return m.id === rId && view.status === 'completed' ? '空闲 · 已交付' : '空闲';
  }
}

export function totalViewTokens(view: RunView): number {
  let total = 0;
  for (const m of Object.values(view.members)) total += m.usage.total;
  return total;
}

export function totalModelRequests(view: RunView): number {
  let n = 0;
  for (const m of Object.values(view.members)) n += m.requests;
  return n;
}

export function totalReworkOrRetries(view: RunView): number {
  let n = view.gate?.reworkCount ?? 0;
  for (const m of Object.values(view.members)) n += m.retries + m.conflicts;
  return n;
}

export interface TouchedFileEntry {
  path: string;
  name: string;
  dir: string;
  ownerId?: string;
  op: 'A' | 'M' | 'D';
}

export function collectTouchedFiles(
  view: RunView,
  gitFiles: Array<{ path: string; op: 'A' | 'M' | 'D' }>,
): TouchedFileEntry[] {
  const byPath = new Map<string, TouchedFileEntry>();
  const gitMap = new Map(gitFiles.map((g) => [g.path.replace(/\\/g, '/'), g.op]));

  for (const id of view.order) {
    const m = view.members[id];
    if (!m) continue;
    for (const raw of m.touchedFiles) {
      const normalized = raw.replace(/\\/g, '/');
      const slash = normalized.lastIndexOf('/');
      byPath.set(normalized, {
        path: normalized,
        name: slash >= 0 ? normalized.slice(slash + 1) : normalized,
        dir: slash >= 0 ? normalized.slice(0, slash + 1) : '',
        ownerId: m.id,
        op: gitMap.get(normalized) ?? 'M',
      });
    }
  }

  for (const g of gitFiles) {
    const normalized = g.path.replace(/\\/g, '/');
    if (byPath.has(normalized)) continue;
    const slash = normalized.lastIndexOf('/');
    byPath.set(normalized, {
      path: normalized,
      name: slash >= 0 ? normalized.slice(slash + 1) : normalized,
      dir: slash >= 0 ? normalized.slice(0, slash + 1) : '',
      op: g.op,
    });
  }

  return [...byPath.values()];
}

export interface ParsedChoice {
  key: string;
  label: string;
}

/** Lightly parse A/B or 1/2 choices if an org.ask_user prompt clearly lists options. */
export function extractQuestionChoices(text: string): ParsedChoice[] {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const found: ParsedChoice[] = [];
  for (const line of lines) {
    const m = line.match(/^(?:[-*]\s*)?(?:\[?([A-D1-4])\]?[\.\)\：:\s]+)(.+)$/);
    if (m && m[1] && m[2]) {
      const label = m[2].trim();
      if (label.length >= 2 && label.length <= 90) {
        found.push({ key: m[1].toUpperCase(), label });
      }
    }
  }
  if (found.length >= 2 && found.length <= 4) return found;
  return [];
}
