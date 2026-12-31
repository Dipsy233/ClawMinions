import {
  emptyUsage, isHireTool, phrase, type AttachmentView, type CapabilityGrantView, type Member, type MemberStatus, type Phrase, type RunView, type WaitStateView,
} from './view-model.js';

export const str = (v: unknown): string =>
  typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v);

export const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && Boolean(x.trim())) : [];

const statuses = new Map<string, MemberStatus>([
  ['running', 'running'], ['active', 'running'], ['queued', 'queued'], ['waiting', 'waiting'],
  ['idle', 'idle'], ['sleeping', 'idle'], ['standby', 'idle'], ['failed', 'failed'], ['retired', 'retired'],
]);

export function applyBudgetTotal(v: RunView, used: unknown): void {
  if (typeof used !== 'number') return;
  v.budget.used = used;
  v.budget.reported = true;
}

export function applyMemberState(m: Member, data: Record<string, unknown>): void {
  if (typeof data.pending === 'number') m.pendingMail = data.pending;
  if (typeof data.retryable === 'boolean') m.retryable = data.retryable;
  const status = typeof data.status === 'string' ? statuses.get(data.status) : undefined;
  if (!status) return;
  if (status !== 'idle') m.standby = false;
  else if (data.status === 'standby' && m.requests === 0) m.standby = true;
  if (status !== 'waiting') m.waitState = undefined;
  if (status === 'running' && m.status === 'retry') return;
  if (status !== m.status) {
    m.activity = undefined;
    m.activeTools = undefined;
    m.queuePosition = undefined;
  }
  m.status = status;
  if (status === 'queued') m.activity = phrase('act.queued');
  if (status === 'failed') m.activity = phrase('act.failed');
}

export function waitProgress(pending: string[], targets: string[], mode: unknown): WaitStateView {
  const remaining = new Set(pending);
  const waitTargets = targets.length ? targets : [...pending];
  return {
    waitingFor: pending,
    waitTargets,
    waitReported: waitTargets.filter(id => !remaining.has(id)),
    mode: mode === 'any' ? 'any' : 'all',
  };
}

const DATA_URL_RE = /^data:/i;

/** Parse and sanitize metadata-only attachment envelopes (never accepts or retains base64 / data URLs). */
export function parseAttachments(raw: unknown): AttachmentView[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out: AttachmentView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const id = typeof obj.id === 'string' ? obj.id.trim() : '';
    const uri = typeof obj.uri === 'string' ? obj.uri.trim() : '';
    const mime = typeof obj.mime === 'string' ? obj.mime.trim() : '';
    const kind = obj.kind === 'workspace' || obj.kind === 'staged'
      ? obj.kind
      : (uri.startsWith('attachment://') ? 'staged' : 'workspace');
    if (!id || !uri || !mime || DATA_URL_RE.test(uri) || DATA_URL_RE.test(id)) continue;
    const bytes = typeof obj.bytes === 'number' && Number.isFinite(obj.bytes) && obj.bytes >= 0 ? Math.floor(obj.bytes) : 0;
    const sha256 = typeof obj.sha256 === 'string' && /^[0-9a-f]{16,64}$/i.test(obj.sha256.trim()) ? obj.sha256.trim() : undefined;
    const width = typeof obj.width === 'number' && Number.isFinite(obj.width) && obj.width > 0 ? Math.floor(obj.width) : undefined;
    const height = typeof obj.height === 'number' && Number.isFinite(obj.height) && obj.height > 0 ? Math.floor(obj.height) : undefined;
    const name = typeof obj.name === 'string' && obj.name.trim() && !DATA_URL_RE.test(obj.name.trim()) ? obj.name.trim().slice(0, 256) : undefined;
    const caption = typeof obj.caption === 'string' && obj.caption.trim() && !DATA_URL_RE.test(obj.caption.trim()) ? obj.caption.trim().slice(0, 512) : undefined;
    out.push({
      id,
      kind,
      uri,
      mime,
      bytes,
      ...(sha256 ? { sha256 } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(name ? { name } : {}),
      ...(caption ? { caption } : {}),
    });
  }
  return out;
}

const IMAGE_ONLY = '[Attached image]';
const FILES_ONLY = '[Attachments]';

/** Protocol placeholders, not UI copy. Keep in sync with the runtime's attachmentPlaceholder. */
export function attachmentOnlyText(refs: readonly Pick<AttachmentView, 'mime'>[] = []): string {
  if (!refs.length) return '';
  return refs.every(ref => ref.mime.startsWith('image/')) ? IMAGE_ONLY : FILES_ONLY;
}

export function attachmentBody(text: string, files?: readonly AttachmentView[]): string {
  return files?.length && (text === IMAGE_ONLY || text === FILES_ONLY) ? '' : text;
}

export function sameAttachments(a?: readonly AttachmentView[], b?: readonly AttachmentView[]): boolean {
  const al = a?.length ?? 0;
  const bl = b?.length ?? 0;
  if (al !== bl) return false;
  for (let i = 0; i < al; i++) {
    const left = a![i]!, right = b![i]!;
    if (left.id !== right.id || left.uri !== right.uri || left.sha256 !== right.sha256 || left.bytes !== right.bytes
      || left.kind !== right.kind || left.mime !== right.mime || left.width !== right.width || left.height !== right.height
      || left.name !== right.name || left.caption !== right.caption) return false;
  }
  return true;
}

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
    if (Array.isArray(obj.to)) return `→ [${obj.to.join(', ')}]`;
    if (Array.isArray(obj.toIds)) return `→ [${obj.toIds.join(', ')}]`;
    if (typeof obj.member === 'string') return obj.member;
    if (typeof obj.targetId === 'string') return obj.targetId;
  } catch {
    const m = trimmed.match(/"(?:path|command|pattern|name|bundle)"\s*:\s*"([^"\\]{1,72})/);
    if (m?.[1]) return m[1];
  }
  return trimmed.replace(/\s+/g, ' ').slice(0, 64);
}

/** Activity is public status, not the trace: never interpolate a command, path or message. */
export function friendlyActivity(toolName: string): Phrase {
  if (isHireTool(toolName)) return phrase('act.tool.hire');
  switch (toolName.replace(/^(?:workspace|org)\./, '')) {
    case 'read': return phrase('act.tool.read');
    case 'search': return phrase('act.tool.search');
    case 'ls': case 'list': return phrase('act.tool.list');
    case 'write': return phrase('act.tool.write');
    case 'edit': return phrase('act.tool.edit');
    case 'shell': return phrase('act.tool.shell');
    case 'send': return phrase('act.tool.send');
    case 'members': return phrase('act.tool.members');
    case 'configure': return phrase('act.tool.configure');
    case 'connect': return phrase('act.tool.connect');
    case 'wait': return phrase('act.tool.wait');
    case 'sleep': return phrase('act.tool.sleep');
    default: return phrase('act.tool.other');
  }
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
  v.rootId ?? v.order.find(id => v.members[id]?.parentId === null) ?? v.order[0];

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
