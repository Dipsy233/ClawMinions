import { buildWords, tr, type Language, type WordStyle } from '@claw-tui/i18n/words';
import {
  isMemberCostKnown,
  isRunCostKnown,
  rootId,
  type ConvItem,
  type Member,
  type Phrase,
  type RunView,
} from '@claw-view';
import { getUserPreferences } from './preferences';

type WordsPack = ReturnType<typeof buildWords>;

const WORDS_CACHE: Record<string, WordsPack> = {
  'zh:plain': buildWords('zh', 'plain'),
  'zh:ship': buildWords('zh', 'ship'),
  'en:plain': buildWords('en', 'plain'),
  'en:ship': buildWords('en', 'ship'),
};

let wordConfigOverride: { language: Language; wordStyle: WordStyle } | null = null;

/** Allow Mobile or tests to override active UI wording pack without mutating Desktop localStorage. */
export function setActiveWordConfigOverride(
  config: { language: Language; wordStyle: WordStyle } | null,
): void {
  wordConfigOverride = config;
}

export function getActiveWordConfig(): { language: Language; wordStyle: WordStyle } {
  if (wordConfigOverride) return wordConfigOverride;
  const prefs = getUserPreferences();
  return { language: prefs.language, wordStyle: prefs.wordStyle };
}

export function getActiveWords(): WordsPack {
  const { language, wordStyle } = getActiveWordConfig();
  return WORDS_CACHE[`${language}:${wordStyle}`] ?? WORDS_CACHE['zh:plain']!;
}

/** UI-only role/term helper respecting plain vs ship nautical skin & zh/en. Never touches prompts or ledger. */
export function uiTerm(
  key: 'root' | 'you' | 'crew' | 'group' | 'system' | 'deliver' | 'ask' | 'inbox',
): string {
  const { language, wordStyle } = getActiveWordConfig();
  const words = getActiveWords().map;
  switch (key) {
    case 'root':
      return words['role.root'];
    case 'you':
      return words['role.you'];
    case 'crew':
      return words['role.crew'];
    case 'group':
      return wordStyle === 'ship'
        ? (language === 'en' ? 'Deck Radio' : '甲板群聊')
        : (language === 'en' ? 'Team Chat' : '团队群聊');
    case 'inbox':
      return wordStyle === 'ship'
        ? (language === 'en' ? "Captain's Cabin" : '船长室 (我的消息)')
        : (language === 'en' ? 'My Messages' : '我的消息');
    case 'system':
      return words['role.system'];
    case 'deliver':
      return words['chat.deliver'];
    case 'ask':
      return words['chat.ask'];
  }
}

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

export function fmtTps(tps: number | undefined, estimated = false): string {
  if (tps === undefined || !Number.isFinite(tps) || tps < 0) return '-- tok/s';
  return `${estimated ? '≈ ' : ''}${tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)} tok/s`;
}

export const TEAM_REALTIME_TPS_HINT = '所有成员最近 10 秒可观测输出的估算吞吐；启动不足 10 秒按实际时长。包含文本、可见思考、工具名和参数；不可见推理无法实时计量，非流式响应不补入窗口。';
export const TEAM_AVERAGE_TPS_HINT = '所有成员累计已确认输出 Token ÷ 累计运行时间。包含工具执行、模型等待与重试，排除等待用户、停止及续跑间隔；进行中的请求用量在结束后计入。';

export function fmtCost(cost: number, known: boolean): string {
  if (!known) return getActiveWords().map['cost.unset'] ?? '未设置';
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
  const words = getActiveWords().map;
  if (id === 'user' || id === 'you') return words['role.you'];
  if (id === 'system') return words['role.system'];
  if (id === rootId(view)) return words['role.root'];
  return view.members[id]?.name ?? id;
}

export function renderPhrase(view: RunView, p?: Phrase, fallback = ''): string {
  if (!p) return fallback;
  return tr(getActiveWords(), p.k, p.a ?? {}, (id: string) => actorLabel(view, id));
}

export type SemanticMemberTone =
  | 'running'
  | 'asking'
  | 'peer-wait'
  | 'queued'
  | 'retry'
  | 'failed'
  | 'done'
  | 'idle'
  | 'retired';

export function resolveMemberTone(view: RunView, m: Member | undefined, asking = false): SemanticMemberTone {
  if (asking) return 'asking';
  if (!m) return 'idle';
  switch (m.status) {
    case 'running':
      return 'running';
    case 'retry':
      return 'retry';
    case 'queued':
      return 'queued';
    case 'waiting':
      return m.waitState?.waitingFor.length ? 'peer-wait' : 'asking';
    case 'failed':
      return 'failed';
    case 'done':
      return 'done';
    case 'retired':
      return 'retired';
    default:
      return m.id === rootId(view) && view.status === 'completed' ? 'done' : 'idle';
  }
}

export function formatWaitProgress(view: RunView, m: Member): string | undefined {
  const ws = m.waitState;
  if (!ws || !ws.waitingFor.length) return undefined;
  const { language } = getActiveWordConfig();
  const total = Math.max(ws.waitTargets.length, ws.waitingFor.length + ws.waitReported.length);
  const done = Math.max(ws.waitReported.length, total - ws.waitingFor.length);
  const sep = language === 'en' ? ', ' : '、';
  const names = ws.waitingFor.slice(0, 2).map((id) => actorLabel(view, id)).join(sep);
  const suffix = ws.waitingFor.length > 2
    ? (language === 'en' ? ` +${ws.waitingFor.length - 2}` : ` 等 ${ws.waitingFor.length} 人`)
    : '';
  const ratio = total > 1 ? ` (${done}/${total})` : '';
  return language === 'en'
    ? `Waiting on ${names}${suffix}${ratio}`
    : `等待 ${names}${suffix}${ratio}`;
}

export function memberStatusText(view: RunView, m: Member): string {
  const { language, wordStyle } = getActiveWordConfig();
  const en = language === 'en';
  const ship = wordStyle === 'ship';
  if (m.status === 'running') {
    if (m.liveText) return en ? `Writing: ${m.liveText}` : `输出中：${m.liveText}`;
    if (m.liveTool) return en ? `Calling: ${m.liveTool}` : `准备调用：${m.liveTool}`;
    if (m.liveThink) return en ? `Thinking: ${m.liveThink}` : `思考中：${m.liveThink}`;
  }
  if (m.status === 'waiting') {
    const waitLabel = formatWaitProgress(view, m);
    if (waitLabel) return waitLabel;
    return en ? (ship ? 'Awaiting Captain' : 'Waiting for you') : (ship ? '请示船长中' : '等你回复');
  }
  if (m.status === 'queued') {
    const cap = view.limits?.maxConcurrent;
    const pos = 'queuePosition' in m && typeof (m as { queuePosition?: unknown }).queuePosition === 'number'
      ? (m as { queuePosition: number }).queuePosition
      : undefined;
    const details = [
      pos && pos > 0 ? (en ? `#${pos}` : `第 ${pos} 位`) : '',
      cap ? (en ? `max ${cap}` : `上限 ${cap}`) : '',
    ].filter(Boolean).join(' · ');
    return en
      ? (details ? `Queued (${details})` : 'Queued for slot')
      : (details ? `排队等待模型请求槽位 (${details})` : '排队等待模型请求槽位');
  }
  if (m.activity) return renderPhrase(view, m.activity);
  const rId = rootId(view);
  if (m.id === rId && m.stepBack && m.status === 'idle') {
    return en
      ? (ship ? 'On bridge · 0 tok standby' : 'Stepped back · 0 tok')
      : (ship ? '舰桥统筹 · 0 tok 休眠' : '幕后统筹 · 团队推进中');
  }
  switch (m.status) {
    case 'running':
      return en ? 'Thinking…' : '思考中…';
    case 'retry':
      return en ? 'Retrying with backoff…' : '异常退避重试中…';
    case 'done':
      return en ? (ship ? 'Docked & delivered' : 'Completed') : (ship ? '靠岸交付' : '已完成交付');
    case 'failed':
      return m.lastError
        ? (en ? `Failed: ${m.lastError.slice(0, 44)}` : `失败：${m.lastError.slice(0, 44)}`)
        : (en ? 'Execution failed' : '执行失败');
    case 'retired':
      return en ? (ship ? 'Ashore' : 'Retired') : (ship ? '已离舰' : '已结束离开');
    default:
      if (m.id === rId && view.status === 'completed') {
        return en ? 'Delivered · standing by' : (ship ? '已靠岸 · 随时起航' : '已交付 · 随时待命');
      }
      if (m.standby && m.requests === 0) return en ? 'Standby · 0 tok' : '待命 · 尚未唤醒';
      if (m.note) return en ? `Idle · ${m.note.slice(0, 36)}` : `休眠 · ${m.note.slice(0, 36)}`;
      return m.requests > 0
        ? (en ? 'Settled · sleeping (0 tok)' : '已完成本轮 · 休眠待命')
        : (en ? 'Sleeping (0 tok)' : '休眠待命');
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
  ownerIds?: string[];
  /** Current Git status and runtime operation records are separate evidence. */
  gitChanged?: boolean;
  currentInputTouched?: boolean;
  op: 'A' | 'M' | 'D';
}

interface TouchedFilesCache {
  runId?: string;
  processedCount: number;
  lastUserSeq: number;
  /** Map from tool item seq -> normalized written file path (parsed once per completed item). */
  writePathBySeq: Map<number, string>;
  /** All write seqs after `lastUserSeq`. */
  currentPaths: Set<string>;
}

const touchedCacheByView = new WeakMap<RunView, TouchedFilesCache>();

function extractWritePathOnce(item: ConvItem): string | undefined {
  if (item.kind !== 'act' || item.status !== 'done' || !/^(workspace\.)?(write|edit)$/.test(item.toolName ?? '')) {
    return undefined;
  }
  if (item.toolArgs) {
    try {
      const args = JSON.parse(item.toolArgs) as { path?: unknown };
      if (typeof args.path === 'string' && args.path.trim()) {
        return args.path.trim().replace(/\\/g, '/');
      }
    } catch { /* Historical records may have no structured arguments. */ }
  }
  if (item.toolTarget?.trim()) {
    return item.toolTarget.trim().replace(/:\d+(?::\d+)?$/, '').replace(/\\/g, '/');
  }
  return undefined;
}

function syncTouchedFilesCache(view: RunView): TouchedFilesCache {
  let cache = touchedCacheByView.get(view);
  const items = view.items;
  if (!cache || cache.runId !== view.runId || items.length < cache.processedCount) {
    cache = {
      runId: view.runId,
      processedCount: 0,
      lastUserSeq: -1,
      writePathBySeq: new Map(),
      currentPaths: new Set(),
    };
    touchedCacheByView.set(view, cache);
  }

  for (let i = cache.processedCount; i < items.length; i++) {
    const item = items[i]!;
    if (item.kind === 'user') {
      cache.lastUserSeq = item.seq;
      cache.currentPaths.clear();
      for (const [seq, path] of cache.writePathBySeq) {
        if (seq > cache.lastUserSeq) cache.currentPaths.add(path);
      }
      continue;
    }
    if (item.kind === 'act') {
      if (item.status !== 'done') {
        // An in-flight tool item at the tail isn't finalized yet; stop advancing cursor past it if running.
        // Note: older completed items after it will still be scanned once it completes, or scan without advancing cursor.
        continue;
      }
      if (!cache.writePathBySeq.has(item.seq)) {
        const p = extractWritePathOnce(item);
        if (p) {
          cache.writePathBySeq.set(item.seq, p);
          if (item.seq > cache.lastUserSeq) cache.currentPaths.add(p);
        }
      }
    }
  }

  // Advance processedCount up to the first still-running item so in-flight acts get re-checked upon completion.
  let nextCursor = cache.processedCount;
  while (nextCursor < items.length) {
    const it = items[nextCursor]!;
    if (it.kind === 'act' && it.status === 'running') break;
    nextCursor++;
  }
  cache.processedCount = nextCursor;
  return cache;
}

export function collectTouchedFiles(
  view: RunView,
  gitFiles: Array<{ path: string; op: 'A' | 'M' | 'D' }>,
): TouchedFileEntry[] {
  const byPath = new Map<string, TouchedFileEntry>();
  const gitMap = new Map(gitFiles.map((g) => [g.path.replace(/\\/g, '/'), g.op]));
  const { currentPaths } = syncTouchedFilesCache(view);

  for (const id of view.order) {
    const m = view.members[id];
    if (!m) continue;
    for (const raw of m.touchedFiles) {
      const normalized = raw.replace(/\\/g, '/');
      const slash = normalized.lastIndexOf('/');
      const prev = byPath.get(normalized);
      byPath.set(normalized, {
        path: normalized,
        name: slash >= 0 ? normalized.slice(slash + 1) : normalized,
        dir: slash >= 0 ? normalized.slice(0, slash + 1) : '',
        ownerId: prev?.ownerId ?? m.id,
        ownerIds: prev?.ownerIds ? (prev.ownerIds.includes(m.id) ? prev.ownerIds : [...prev.ownerIds, m.id]) : [m.id],
        gitChanged: gitMap.has(normalized),
        currentInputTouched: currentPaths.has(normalized),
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
      gitChanged: true,
      currentInputTouched: currentPaths.has(normalized),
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
