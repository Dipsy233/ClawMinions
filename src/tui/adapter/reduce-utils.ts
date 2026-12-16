import {
  emptyUsage, phrase, type CapabilityGrantView, type Member, type Phrase, type RunView,
} from '../model/view-model.js';

export const str = (v: unknown): string =>
  typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);

export const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];

export function parseCapabilityGrants(raw: unknown): CapabilityGrantView[] {
  if (!Array.isArray(raw)) return [];
  const out: CapabilityGrantView[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push({ name: item.trim(), delegable: false, deferred: false });
    } else if (item && typeof item === 'object' && !Array.isArray(item) && typeof (item as { name?: unknown }).name === 'string') {
      const obj = item as { name: string; delegable?: unknown; deferred?: unknown };
      out.push({
        name: obj.name,
        delegable: obj.delegable === true,
        deferred: obj.deferred === true,
      });
    }
  }
  return out;
}

export function summarizeToolArgs(toolName: string, data: Record<string, unknown>): string {
  if (typeof data.argsPreview === 'string' && data.argsPreview.trim() && !data.argsPreview.trim().startsWith('{')) {
    return data.argsPreview.trim();
  }
  const raw = typeof data.arguments === 'string'
    ? data.arguments
    : typeof data.argsPreview === 'string'
      ? data.argsPreview
      : '';
  if (!raw.trim()) return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return trimmed.slice(0, 80);

  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof obj.path === 'string') {
      const range = obj.startLine ? `:${String(obj.startLine)}${obj.endLine ? '-' + String(obj.endLine) : ''}` : '';
      return `${obj.path}${range}`;
    }
    if (typeof obj.command === 'string') return obj.command.replace(/\s+/g, ' ').slice(0, 72);
    if (typeof obj.pattern === 'string') return `/${obj.pattern}/${typeof obj.path === 'string' ? ' ' + obj.path : ''}`;
    if (Array.isArray(obj.members)) {
      return `${obj.members.length} members${obj.stepBack === true ? ' · stepBack' : ''}`;
    }
    if (typeof obj.name === 'string') return obj.name;
    if (typeof obj.bundle === 'string') return `bundle:${obj.bundle}`;
    if (typeof obj.to === 'string') return `→ ${obj.to}`;
    if (Array.isArray(obj.toIds)) return `→ [${obj.toIds.join(', ')}]`;
    if (typeof obj.targetId === 'string') return obj.targetId;
  } catch {
    const m = trimmed.match(/"(?:path|command|pattern|name|bundle)"\s*:\s*"([^"\\]{1,72})/);
    if (m?.[1]) return m[1];
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 64);
}

const raw = (text: string): Phrase => phrase('act.raw', { text });

export function friendlyActivity(toolName: string, summary: string): Phrase {
  if (toolName === 'write' || toolName === 'edit' || toolName === 'workspace.write' || toolName === 'workspace.edit') {
    return summary ? phrase('act.edit', { s: summary }) : phrase('act.editFile');
  }
  if (toolName === 'read' || toolName === 'ls' || toolName === 'search' || toolName === 'workspace.read' || toolName === 'workspace.list' || toolName === 'workspace.search') {
    return raw(`⌕ ${summary || toolName.replace('workspace.', '')}`);
  }
  if (toolName === 'shell' || toolName === 'workspace.shell') return raw(`⚙ ${summary || 'shell'}`);
  if (toolName === 'spawn_team' || toolName === 'spawn' || toolName === 'org.spawn_team' || toolName === 'org.spawn') return phrase('act.spawn', { s: summary });
  return raw(summary ? `${toolName} ${summary}` : toolName);
}

/** Display label for a model error; the original kind / HTTP status always goes into `{raw}` untranslated. */
export function classifyError(d: Record<string, unknown>): Phrase {
  const kind = typeof d.kind === 'string' ? d.kind : '';
  const status = typeof d.status === 'number' ? d.status : Number(d.status) || 0;
  const original = [status ? `HTTP ${status}` : '', kind && kind !== 'upstream' ? kind : ''].filter(Boolean).join(' ') || 'upstream';
  const a = { raw: original };
  if (kind === 'rate_limit' || status === 429) return phrase('err.rateLimit', a);
  if (kind === 'stream_idle') return phrase('err.streamIdle', a);
  if (kind === 'timeout' || status === 408 || status === 504 || status === 524) return phrase('err.timeout', a);
  if (kind === 'connection') return phrase('err.connection', a);
  if (kind === 'length') return phrase('err.length', a);
  if (kind === 'quota') return phrase('err.quota', a);
  if (kind === 'auth') return phrase('err.auth', a);
  if (status >= 500) return phrase('err.server', a);
  if (status >= 400) return phrase('err.client', a);
  return phrase('err.other', a);
}

export function ensureMember(v: RunView, id: string, at: number): Member {
  let m = v.members[id];
  if (!m) {
    m = {
      id,
      name: id,
      parentId: null,
      model: '',
      status: 'idle',
      stepBack: false,
      capabilities: [],
      writablePaths: [],
      contacts: [],
      touchedFiles: [],
      pendingMail: 0,
      usage: emptyUsage(),
      cost: 0,
      savedCacheCost: 0,
      pricedUsageCount: 0,
      unpricedUsageCount: 0,
      unpricedCacheCount: 0,
      requests: 0,
      failedRequests: 0,
      retries: 0,
      tools: 0,
      toolErrors: 0,
      denials: 0,
      conflicts: 0,
      modelMs: 0,
      toolMs: 0,
      prevCached: 0,
      createdAt: at,
      lastAt: at,
      spans: [],
    };
    v.members[id] = m;
    v.order.push(id);
  }
  return m;
}

export const rootId = (v: RunView): string | undefined =>
  v.order.find(id => v.members[id]?.parentId === null) ?? v.order[0];

export interface ActorLabels {
  root: string;
  you: string;
  system: string;
}

export function displayName(
  v: RunView,
  id: string | undefined,
  labels: ActorLabels = { root: 'Lead', you: 'You', system: 'System' },
): string {
  if (!id) return '?';
  if (id === 'user' || id === 'you') return labels.you;
  if (id === 'system') return labels.system;
  if (id === rootId(v)) return labels.root;
  const m = v.members[id];
  return m ? m.name : id;
}
