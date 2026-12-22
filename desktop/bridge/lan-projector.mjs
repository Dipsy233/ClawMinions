/**
 * LAN security projection, secret redaction, UI state slimming, and per-run artifact registry.
 */
import { validateArtifactPath } from './lan/index.mjs';
import { parseAttachmentUri } from './attachments.mjs';

const LAN_RUN_STATUSES = new Set([
  'running',
  'idle',
  'waiting',
  'queued',
  'pending',
  'starting',
  'asking',
  'blocked',
  'completed',
  'stopped',
  'failed',
  'error',
]);

export function computeEventsLastSeq(events) {
  if (!Array.isArray(events) || events.length === 0) return 0;
  let maxSeq = 0;
  for (const ev of events) {
    if (ev && typeof ev === 'object') {
      const seq = Number(ev.seq);
      if (Number.isSafeInteger(seq) && seq > maxSeq) {
        maxSeq = seq;
      }
    }
  }
  return maxSeq;
}

export function isSafeLanWorkspacePath(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.replaceAll('\\', '/').trim();
  if (!normalized || normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return false;
  const parts = normalized.split('/');
  if (
    parts.some(
      (part) =>
        !part ||
        part === '..' ||
        part.startsWith('.') ||
        /^(?:node_modules|\.claw|\.clawminions|models|credentials?|secrets?)$/i.test(part),
    )
  ) {
    return false;
  }
  if (
    /(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks)|[^/]*(?:credential|secret)[^/]*|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|tokens?\.json)$/i.test(
      normalized,
    )
  ) {
    return false;
  }
  return true;
}

const WORKSPACE_KEY_RE = /^ws_[0-9a-f]{16}$/;
const SESSION_KEY_RE = /^(ws_[0-9a-f]{16})__([a-zA-Z0-9._-]+)$/;

export function projectLanSessionSnapshot(raw, runId, extra = {}) {
  const safeLabel = (value, max) =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(value)
      ? value
      : null;
  const safeName = (value, max) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f<>]/.test(trimmed)) return null;
    return trimmed;
  };
  const safeStatus = (value) => {
    const status = safeLabel(value, 48)?.toLowerCase();
    return status && LAN_RUN_STATUSES.has(status) ? status : null;
  };
  const rawMembers = raw?.minions ?? raw?.members;
  const values = Array.isArray(rawMembers)
    ? rawMembers
    : rawMembers && typeof rawMembers === 'object'
      ? Object.values(rawMembers)
      : [];
  const members = values.slice(0, 128).flatMap((member) => {
    if (!member || typeof member !== 'object' || Array.isArray(member)) return [];
    const id = safeLabel(member.id ?? member.minionId ?? member.name, 64);
    if (!id) return [];
    return [{ id, name: safeName(member.name ?? id, 64) ?? id, status: safeStatus(member.status) }];
  });
  const wsKey = typeof extra?.workspaceKey === 'string' && WORKSPACE_KEY_RE.test(extra.workspaceKey.trim())
    ? extra.workspaceKey.trim()
    : undefined;
  const sk = typeof extra?.sessionKey === 'string' && SESSION_KEY_RE.test(extra.sessionKey.trim())
    ? extra.sessionKey.trim()
    : undefined;
  return {
    type: 'session_snapshot',
    runId: runId === '' ? '' : (safeLabel(runId, 128) ?? ''),
    ...(wsKey ? { workspaceKey: wsKey } : {}),
    ...(sk ? { sessionKey: sk } : {}),
    status: safeStatus(raw?.status),
    members,
  };
}

/**
 * Strip bulky LLM conversation histories before sending RuntimeState over stdout.
 */
export function slimStateForUi(state) {
  if (!state || typeof state !== 'object') return state;
  const copy = { ...state };
  if (copy.historyByMinion) {
    const counts = {};
    for (const [id, hist] of Object.entries(copy.historyByMinion)) {
      counts[id] = Array.isArray(hist) ? hist.length : 0;
    }
    copy.historyCounts = counts;
    delete copy.historyByMinion;
  }
  if (Array.isArray(copy.minions)) {
    copy.minions = copy.minions.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const { systemPrompt: _sys, history: _history, ...rest } = m;
      return rest;
    });
  }
  return copy;
}

/**
 * Per-run artifact allow-list registry for LAN file/diff access.
 */
export class ArtifactRegistry {
  constructor() {
    this.allPaths = new Set();
    this.byRun = new Map();
  }

  record(runIdKey, rawPath) {
    const normalized = String(rawPath ?? '').replaceAll('\\', '/').trim();
    if (!normalized || !isSafeLanWorkspacePath(normalized)) return null;
    this.allPaths.add(normalized);
    if (runIdKey) {
      let set = this.byRun.get(runIdKey);
      if (!set) {
        set = new Set();
        this.byRun.set(runIdKey, set);
      }
      set.add(normalized);
    }
    return normalized;
  }

  recordFromState(stateObj, runIdKey) {
    const collected = new Set();
    if (stateObj && typeof stateObj === 'object' && stateObj.touchedByMinion && typeof stateObj.touchedByMinion === 'object') {
      for (const files of Object.values(stateObj.touchedByMinion)) {
        if (!Array.isArray(files)) continue;
        for (const rawPath of files) {
          if (typeof rawPath !== 'string') continue;
          const normalized = this.record(runIdKey, rawPath);
          if (normalized) collected.add(normalized);
        }
      }
    }
    return collected;
  }

  getForRun(runIdKey) {
    return this.byRun.get(runIdKey) ?? new Set();
  }

  removeRun(runIdKey) {
    if (!runIdKey) return;
    this.byRun.delete(runIdKey);
    this.allPaths.clear();
    for (const set of this.byRun.values()) {
      for (const p of set) this.allPaths.add(p);
    }
  }

  async assertAllowed(workspace, path, targetRunId) {
    const normalized = String(path ?? '').replaceAll('\\', '/').trim();
    const scopedRunId = typeof targetRunId === 'string' && targetRunId.trim() ? targetRunId.trim() : '';
    if (scopedRunId) {
      const runSet = this.byRun.get(scopedRunId);
      if (!runSet || (!runSet.has(normalized) && !runSet.has(path))) {
        throw new Error('Artifact is not recorded in the requested session');
      }
    } else if (!this.allPaths.has(normalized) && !this.allPaths.has(path)) {
      throw new Error('Artifact is not recorded in the current session');
    }
    if (!isSafeLanWorkspacePath(normalized)) {
      throw new Error('Private configuration is not available on LAN');
    }
    await validateArtifactPath(workspace, normalized);
    return normalized;
  }
}

export function createLanProjector({ bridge, claw, artifacts, getSessionId }) {
  const redact = (value) => {
    if (typeof value === 'string') {
      let text = value
        .replace(/([?&](?:api[_-]?key|key|token|secret|access_token)=)[^&\s]+/gi, '$1[redacted]')
        .replace(/\b((?:https?|socks5h?|socks4a?|ftp):\/\/)([^/\s@:]+):([^/\s@]+)@/gi, '$1[redacted]:[redacted]@')
        .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|ghp_[a-zA-Z0-9]{10,}|Bearer\s+[a-zA-Z0-9._-]{8,})\b/g, '[redacted]');
      const maskConfiguredSecrets = (node) => {
        if (!node || typeof node !== 'object') return;
        for (const [key, child] of Object.entries(node)) {
          if (/api.?key|authorization|password|secret|token/i.test(key) && typeof child === 'string' && child.length >= 4) {
            text = text.split(child).join('[redacted]');
          } else if (child && typeof child === 'object') {
            maskConfiguredSecrets(child);
          }
        }
      };
      maskConfiguredSecrets(bridge.models);
      return typeof claw.redactSecrets === 'function' ? claw.redactSecrets(text) : text;
    }
    if (Array.isArray(value)) return value.map(redact);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = /api.?key|authorization|password|secret|token/i.test(k) && typeof v === 'string' ? '[redacted]' : redact(v);
      }
      return out;
    }
    return value;
  };

  const safeEvent = (event, fallbackRunId, artifactKey) => {
    const out = { type: event.type };
    const evRunId =
      typeof event.runId === 'string' && event.runId.trim()
        ? event.runId.trim()
        : fallbackRunId || getSessionId() || undefined;
    const recordKey = (typeof artifactKey === 'string' && artifactKey.trim()) ? artifactKey.trim() : evRunId;
    if (evRunId) out.runId = evRunId;
    if (typeof event.seq === 'number' && Number.isSafeInteger(event.seq)) out.seq = event.seq;
    if (event.timestamp) out.timestamp = event.timestamp;
    if (event.minionId) out.minionId = event.minionId;
    if (event.ephemeral === true) out.ephemeral = true;
    if (typeof event.model === 'string') out.model = redact(event.model).slice(0, 160);
    if (typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)) out.durationMs = event.durationMs;
    if (event.usage && typeof event.usage === 'object') {
      const usage = {};
      for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'reasoningTokens']) {
        const value = event.usage[key];
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) usage[key] = value;
      }
      out.usage = usage;
    }
    const d = event.data && typeof event.data === 'object' ? event.data : null;
    if (!d) return out;
    const data = {};
    const copy = (...keys) => {
      for (const k of keys) if (d[k] !== undefined) data[k] = redact(d[k]);
    };
    const copyAttachments = () => {
      if (!Array.isArray(d.attachments) || d.attachments.length === 0) return;
      const safeList = [];
      for (const item of d.attachments.slice(0, 16)) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const rawUri = typeof item.uri === 'string' ? item.uri.trim() : '';
        const rawId = typeof item.id === 'string' ? item.id.trim() : '';
        if (!rawUri || /^data:/i.test(rawUri) || /^data:/i.test(rawId)) continue;
        const parsed = parseAttachmentUri(rawUri, false) || (item.kind === 'staged' ? parseAttachmentUri(rawId, true) : undefined);
        const isSafeWs = !parsed && isSafeLanWorkspacePath(rawUri);
        if (!parsed && !isSafeWs) continue;
        const cleanUri = parsed ? parsed.uri : rawUri.replaceAll('\\', '/');
        const mime = parsed ? parsed.mime : (typeof item.mime === 'string' && /^image\/(?:png|jpeg|gif|webp)$/i.test(item.mime.trim()) ? item.mime.trim().toLowerCase() : 'image/png');
        const sha256 = parsed ? parsed.sha256 : (typeof item.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(item.sha256.trim()) ? item.sha256.trim().toLowerCase() : undefined);
        const bytes = typeof item.bytes === 'number' && Number.isFinite(item.bytes) && item.bytes >= 0 ? Math.floor(item.bytes) : 0;
        const width = typeof item.width === 'number' && Number.isFinite(item.width) && item.width > 0 ? Math.floor(item.width) : undefined;
        const height = typeof item.height === 'number' && Number.isFinite(item.height) && item.height > 0 ? Math.floor(item.height) : undefined;
        const name = typeof item.name === 'string' && item.name.trim() && !/^data:/i.test(item.name.trim())
          ? redact(item.name.trim()).slice(0, 180)
          : undefined;
        const caption = typeof item.caption === 'string' && item.caption.trim() && !/^data:/i.test(item.caption.trim())
          ? redact(item.caption.trim()).slice(0, 512)
          : undefined;
        safeList.push({
          id: parsed ? parsed.id : (rawId || cleanUri),
          kind: parsed ? 'staged' : 'workspace',
          uri: cleanUri,
          mime,
          bytes,
          ...(sha256 ? { sha256 } : {}),
          ...(width !== undefined ? { width } : {}),
          ...(height !== undefined ? { height } : {}),
          ...(name ? { name } : {}),
          ...(caption ? { caption } : {}),
        });
      }
      if (safeList.length > 0) data.attachments = safeList;
    };
    switch (event.type) {
      case 'runtime.start':
        copy('goal', 'rootId', 'limits');
        copyAttachments();
        break;
      case 'runtime.resume':
        copy('fromStatus', 'resumedFrom', 'retryTarget');
        break;
      case 'runtime.complete':
        copy('output', 'reason', 'stats');
        break;
      case 'runtime.stop':
        copy('reason', 'stats');
        break;
      case 'minion.spawn':
      case 'minion.created':
        copy(
          'name',
          'model',
          'parentId',
          'spawnedBy',
          'kind',
          'capabilities',
          'writablePaths',
          'contacts',
          'start',
          'waitFor',
          'waitMode',
          'initialMessage',
          'brief',
          'briefPreview',
          'instructions',
          'instructionsPreview',
        );
        break;
      case 'minion.configure':
      case 'minion.configured':
        copy(
          'name',
          'model',
          'capabilities',
          'writablePaths',
          'contacts',
          'waitFor',
          'waitMode',
          'brief',
          'briefPreview',
          'instructions',
          'instructionsPreview',
          'fields',
        );
        break;
      case 'minion.retired':
      case 'minion.retire':
        copy('reason');
        break;
      case 'minion.wake':
      case 'minion.wake.start':
        copy('wake', 'messageCount');
        break;
      case 'minion.wake.end':
        copy('wake', 'status', 'responsePreview');
        break;
      case 'minion.sleep':
      case 'minion.wait.start':
      case 'minion.wait':
        copy('pending', 'targets', 'reported', 'mode', 'waitingFor', 'waitTargets', 'reason');
        break;
      case 'minion.wait.end':
      case 'wait.settled':
        copy('reason');
        break;
      case 'minion.error':
        copy('error', 'reason');
        if (typeof data.error === 'string') data.error = data.error.slice(0, 500);
        break;
      case 'minion.retry':
        copy('attempt', 'maxAttempts', 'delayMs', 'reason');
        break;
      case 'minion.compact':
        copy('trigger', 'beforeTokens', 'afterTokens', 'removedMessages', 'summary');
        break;
      case 'model.delta':
        copy('requestId', 'delta', 'kind', 'channel');
        break;
      case 'model.queued':
      case 'model.acquired':
      case 'model.start':
      case 'model.retry':
      case 'model.complete':
      case 'model.error':
        copy('requestId', 'position', 'active', 'limit', 'attempt', 'maxRetries', 'delayMs', 'error', 'status', 'kind', 'reasoning', 'contextTokens', 'contextWindowTokens', 'requestBytes', 'ttftMs', 'attempts');
        break;
      case 'model.message':
        copy('requestId', 'content');
        break;
      case 'model.usage':
        copy('usage', 'contextTokens', 'contextWindowTokens', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'cacheWriteTokens', 'totalTokens', 'model');
        break;
      case 'tool.start':
      case 'tool.call':
      case 'tool.error':
      case 'tool.complete': {
        copy('toolCallId', 'name', 'ok', 'exitCode', 'recipients', 'queued');
        const toolName = String(d.name ?? d.tool ?? '');
        let args = d.args && typeof d.args === 'object' ? d.args : null;
        if (!args && d.arguments !== undefined) {
          try {
            const parsed = typeof d.arguments === 'string' ? JSON.parse(d.arguments) : d.arguments;
            if (parsed && typeof parsed === 'object') args = parsed;
          } catch { /* ignore malformed arguments */ }
        }
        let argsPreview;
        let artifactPath;
        if (event.type === 'tool.complete' && d.ok === false) {
          data.error = typeof d.error === 'string' ? redact(d.error).slice(0, 500) : '工具执行失败';
        } else if (event.type === 'tool.error' && typeof d.error === 'string') {
          data.error = redact(d.error).slice(0, 220);
        }
        if (/^(workspace\.)?(write|edit)$/.test(toolName)) {
          if (typeof args?.path === 'string') {
            const path = args.path.replaceAll('\\', '/');
            if (isSafeLanWorkspacePath(path)) {
              if (event.type === 'tool.complete' && d.ok !== false) {
                artifacts.record(recordKey, path);
                artifactPath = path;
              }
              argsPreview = path;
            }
          }
          if (!argsPreview && typeof d.resultSummary === 'string') {
            const m = d.resultSummary.match(/(?:wrote|edited|updated|created|saved)\s+([^\s:,(]+)/i);
            const path = m?.[1]?.replaceAll('\\', '/');
            if (path && isSafeLanWorkspacePath(path)) {
              if (event.type === 'tool.complete' && d.ok !== false) {
                artifacts.record(recordKey, path);
                artifactPath = path;
              }
              argsPreview = path;
            }
          }
          if (event.type === 'tool.complete' && d.ok !== false && d.result && typeof d.result === 'object') {
            for (const key of ['path', 'file', 'filePath']) {
              const p = typeof d.result[key] === 'string' ? d.result[key].replaceAll('\\', '/') : '';
              if (p && isSafeLanWorkspacePath(p)) {
                artifacts.record(recordKey, p);
                artifactPath = p;
                argsPreview = p;
                break;
              }
            }
          }
        } else if (/^(workspace\.)?(read|ls|search|glob|list)$/.test(toolName)) {
          if (typeof args?.path === 'string') {
            const p = args.path.replaceAll('\\', '/');
            const parsedAtt = parseAttachmentUri(p, false);
            if (parsedAtt) {
              argsPreview = parsedAtt.uri;
            } else if (isSafeLanWorkspacePath(p)) {
              const range =
                typeof args.startLine === 'number' && typeof args.endLine === 'number'
                  ? `:${args.startLine}-${args.endLine}`
                  : '';
              argsPreview = `${p}${range}`;
            }
          } else if (typeof args?.pattern === 'string') {
            argsPreview = redact(`/${String(args.pattern).slice(0, 48)}/`);
          }
        } else if (/^(workspace\.)?shell$/.test(toolName) && typeof args?.command === 'string') {
          const firstToken = args.command.trim().split(/\s+/)[0] ?? '';
          if (firstToken && /^[a-zA-Z0-9._/-]{1,32}$/.test(firstToken)) argsPreview = firstToken;
        } else if (/^(org\.)?(spawn|spawn_team|send|wait|configure|retire)$/.test(toolName)) {
          const summaryBits = [];
          if (typeof args?.name === 'string') summaryBits.push(args.name);
          if (typeof args?.to === 'string') summaryBits.push(`-> ${args.to}`);
          else if (Array.isArray(args?.to)) summaryBits.push(`-> ${args.to.slice(0, 4).join(',')}`);
          if (Array.isArray(args?.members)) summaryBits.push(`${args.members.length} members`);
          if (summaryBits.length) argsPreview = redact(summaryBits.join(' '));
        }
        if (argsPreview) data.argsPreview = argsPreview;
        if (artifactPath) data.artifactPath = artifactPath;
        if (event.type === 'tool.complete') {
          if (d.ok === false) {
            data.resultSummary = typeof d.resultSummary === 'string' ? redact(d.resultSummary).slice(0, 500) : data.error;
          } else if (artifactPath) {
            data.resultSummary = `wrote ${artifactPath}`;
          } else if (typeof d.resultSummary === 'string') {
            const firstLine = redact(d.resultSummary).split(/\r?\n/)[0]?.trim() ?? '';
            if (firstLine) data.resultSummary = firstLine.slice(0, 120);
          }
        }
        break;
      }
      case 'mailbox.send':
      case 'mailbox.deliver':
      case 'message':
      case 'user.message':
        copy('id', 'from', 'to', 'content', 'kind', 'replyTo', 'messageId');
        copyAttachments();
        break;
      case 'user.question':
      case 'user.ask':
        copy('id', 'from', 'question', 'choices', 'options', 'context');
        break;
      case 'user.resume':
      case 'user.answer':
        copy('id', 'to', 'answer', 'content', 'recipients', 'resumedPeers');
        copyAttachments();
        break;
      case 'user.notify':
        copy('message');
        break;
      case 'budget.warning':
      case 'budget.exhausted':
        copy('used', 'max', 'percent', 'reason');
        break;
      case 'gate.updated':
        copy('requiredFiles', 'forbiddenPatterns', 'protectedPaths', 'command', 'status', 'summary', 'failures', 'reworkCount');
        break;
      case 'gate.passed':
      case 'gate.rejected':
      case 'gate.pass':
      case 'gate.reject':
        copy('status', 'summary', 'failures', 'command', 'count');
        break;
      default:
        copy('status', 'reason', 'name', 'from', 'to', 'content');
        break;
    }
    if (Object.keys(data).length) out.data = data;
    return out;
  };

  const projectLanModels = (models) => {
    const out = {};
    for (const [alias, cfg] of Object.entries(models || {})) {
      if (!cfg || typeof cfg !== 'object') continue;
      const entry = {};
      for (const k of ['model', 'protocol', 'description', 'contextWindowTokens', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion']) {
        if (cfg[k] !== undefined) entry[k] = typeof cfg[k] === 'string' ? redact(cfg[k]) : cfg[k];
      }
      out[alias] = entry;
    }
    return out;
  };

  const projectLanModelEntry = (entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
    const out = {};
    const hasKey = typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0;
    for (const key of ['model', 'protocol', 'description', 'baseUrl', 'apiKeyEnv', 'contextWindowTokens', 'maxTokens', 'thinkingLevel', 'thinkingField', 'stream', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion']) {
      if (entry[key] !== undefined) out[key] = typeof entry[key] === 'string' ? redact(entry[key]) : entry[key];
    }
    if (hasKey) out.hasApiKey = true;
    return out;
  };

  const projectLanProfileDoc = (doc) => {
    if (!doc || typeof doc !== 'object') return {};
    const out = {};
    const hasKey = typeof doc.apiKey === 'string' && doc.apiKey.trim().length > 0;
    for (const key of ['name', 'description', 'protocol', 'baseUrl', 'apiKeyEnv', 'defaultModel', 'default', 'contextWindowTokens', 'maxTokens', 'thinkingLevel', 'thinkingField', 'stream', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion']) {
      if (doc[key] !== undefined) out[key] = typeof doc[key] === 'string' ? redact(doc[key]) : doc[key];
    }
    if (hasKey) out.hasApiKey = true;
    if (doc.models && typeof doc.models === 'object' && !Array.isArray(doc.models)) {
      out.models = {};
      for (const [alias, cfg] of Object.entries(doc.models)) {
        out.models[alias] = projectLanModelEntry(cfg);
      }
    }
    return out;
  };

  const projectLanProfiles = (list) => {
    if (!Array.isArray(list)) return [];
    return list.map((p) => ({
      id: p.id,
      name: p.name,
      ...(p.description ? { description: redact(p.description) } : {}),
      source: p.source,
      active: Boolean(p.active),
      ready: Boolean(p.ready),
      ...(p.error ? { error: redact(p.error) } : {}),
      ...(p.protocol ? { protocol: p.protocol } : {}),
      ...(p.defaultModel ? { defaultModel: p.defaultModel } : {}),
      aliases: Array.isArray(p.aliases) ? [...p.aliases] : [],
      ...(Array.isArray(p.missingEnv) ? { missingEnv: p.missingEnv.filter((value) => typeof value === 'string').slice(0, 32) } : { missingEnv: [] }),
      ...(p.models ? { models: projectLanModels(p.models) } : {}),
    }));
  };

  const projectLanResources = (res) => {
    if (!res || typeof res !== 'object') return null;
    const projectPluginCommands = (commands) =>
      Array.isArray(commands)
        ? commands
            .map((cmd) => {
              if (typeof cmd === 'string') return cmd;
              if (cmd && typeof cmd === 'object' && typeof cmd.name === 'string') {
                return cmd.name;
              }
              return '';
            })
            .filter(Boolean)
            .slice(0, 64)
        : [];
    const strip = (arr, kind) =>
      Array.isArray(arr)
        ? arr.map((item) => ({
            id: item.id,
            name: item.name,
            ...(item.description ? { description: redact(item.description) } : {}),
            source: item.source,
            enabled: Boolean(item.enabled),
            loaded: Boolean(item.loaded),
            ...(item.error ? { error: redact(item.error) } : {}),
            ...(kind === 'plugin'
              ? {
                  ...(typeof item.version === 'string' && item.version ? { version: redact(item.version).slice(0, 32) } : {}),
                  ...(item.status === 'active' || item.status === 'disabled' || item.status === 'error'
                    ? { status: item.status }
                    : {}),
                  ...(Array.isArray(item.tags)
                    ? { tags: item.tags.filter((t) => typeof t === 'string' && t.trim()).map((t) => redact(t.trim()).slice(0, 32)).slice(0, 16) }
                    : {}),
                  tools: Array.isArray(item.tools) ? item.tools.filter((t) => typeof t === 'string').slice(0, 128) : [],
                  commands: projectPluginCommands(item.commands),
                }
              : {}),
            ...(kind === 'mcp' ? { transport: item.transport, tools: Array.isArray(item.tools) ? [...item.tools] : [] } : {}),
            ...(kind === 'skill' && item.command ? { command: item.command } : {}),
          }))
        : [];
    return {
      plugins: strip(res.plugins, 'plugin'),
      mcp: strip(res.mcp, 'mcp'),
      skills: strip(res.skills, 'skill'),
    };
  };

  const projectLanCompactSettings = (cfg) => {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
    const sameFile = Boolean(cfg.globalFile && cfg.projectFile && cfg.globalFile === cfg.projectFile);
    return {
      global: cfg.global ?? { enabled: true, thresholdPercent: 90, maxRequests: 0 },
      project: cfg.project ?? {},
      globalFile: 'global',
      projectFile: sameFile ? 'global' : 'project',
    };
  };

  const projectLanRecentRuns = (runs) => {
    if (!Array.isArray(runs)) return [];
    return runs
      .filter((run) => run && typeof run.runId === 'string' && /^[a-zA-Z0-9._-]+$/.test(run.runId))
      .map((run) => {
        const item = {
          runId: run.runId,
          goal: redact(String(run.goal ?? '')),
          status: typeof run.status === 'string' ? run.status : 'idle',
          updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : '',
        };
        if (typeof run.totalTokens === 'number' && Number.isFinite(run.totalTokens)) item.totalTokens = run.totalTokens;
        if (typeof run.minions === 'number' && Number.isFinite(run.minions)) item.minions = run.minions;
        if (typeof run.workspaceKey === 'string' && WORKSPACE_KEY_RE.test(run.workspaceKey.trim())) {
          item.workspaceKey = run.workspaceKey.trim();
        }
        if (typeof run.workspaceName === 'string' && run.workspaceName.trim()) {
          item.workspaceName = redact(run.workspaceName.trim()).slice(0, 128);
        }
        if (typeof run.sessionKey === 'string' && SESSION_KEY_RE.test(run.sessionKey.trim())) {
          item.sessionKey = run.sessionKey.trim();
        }
        return item;
      });
  };

  const projectLanRawProfilePayload = (payload) => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const raw = payload.raw && typeof payload.raw === 'object' && !Array.isArray(payload.raw) ? payload.raw : {};
    const rawModels = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? raw.models : {};
    const topHasKey = typeof raw.apiKey === 'string' && raw.apiKey.trim().length > 0;
    const anyAliasKey = Object.values(rawModels).some(
      (entry) => entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0,
    );
    const safeRaw = {
      ...projectLanModelEntry(raw),
      ...(typeof raw.name === 'string' ? { name: redact(raw.name) } : {}),
      defaultModel: typeof raw.defaultModel === 'string' ? raw.defaultModel : 'default',
      models: Object.fromEntries(Object.entries(rawModels).map(([alias, entry]) => [alias, projectLanModelEntry(entry)])),
    };
    if (topHasKey || anyAliasKey) safeRaw.hasApiKey = true;
    return {
      id: String(payload.id ?? ''),
      source: payload.source === 'project' || payload.source === 'config' ? payload.source : 'global',
      active: Boolean(payload.active),
      hasApiKey: topHasKey || anyAliasKey,
      raw: safeRaw,
    };
  };

  return {
    redact,
    safeEvent,
    projectLanModels,
    projectLanModelEntry,
    projectLanProfileDoc,
    projectLanRawProfilePayload,
    projectLanProfiles,
    projectLanResources,
    projectLanCompactSettings,
    projectLanRecentRuns,
  };
}
