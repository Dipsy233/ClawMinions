#!/usr/bin/env node
/**
 * ClawMinions Desktop NDJSON Bridge
 *
 * Mounts a custom CliTuiHost onto ClawMinions' production CLI (`main`) in zero-argument
 * interactive standby mode and bridges live RuntimeEvents, state snapshots, and RPC commands
 * over newline-delimited JSON on stdin/stdout for the Tauri Rust backend.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rawStdoutWrite = process.stdout.write.bind(process.stdout);

// Keep stdout strictly reserved for NDJSON protocol frames.
console.log = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);
console.info = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);

let captureLanFrame = () => {};
function emitFrame(frame) {
  captureLanFrame(frame);
  rawStdoutWrite(`${JSON.stringify(frame)}\n`);
}

function parseCliArgs(argv) {
  let workspace = process.cwd();
  let cliEntry = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspace = resolve(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      workspace = resolve(arg.slice('--workspace='.length));
    } else if (arg === '--cli-entry' && argv[i + 1]) {
      cliEntry = resolve(argv[++i]);
    } else if (arg.startsWith('--cli-entry=')) {
      cliEntry = resolve(arg.slice('--cli-entry='.length));
    }
  }
  return { workspace, cliEntry };
}

function resolveClawModulePath(explicitEntry) {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const candidates = [
    explicitEntry,
    process.env.CLAW_CLI_ENTRY,
    resolve(here, '../clawminions-sdk.mjs'),
    resolve(here, '../../dist/index.js'),
    resolve(here, '../../dist/cli/index.js'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `ClawMinions build artifact not found (checked ${candidates.join(', ')}). Run "npm run build" in the repository root first.`,
  );
}

function runGit(workspace, args) {
  return new Promise((done) => {
    execFile(
      'git',
      ['-C', workspace, ...args],
      { timeout: 4000, windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) done(null);
        else done(stdout);
      },
    );
  });
}

function safeResolveWorkspacePath(workspace, relPath) {
  const full = resolve(workspace, relPath);
  const rel = relative(workspace, full);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Path "${relPath}" escapes workspace boundary`);
  }
  return full;
}

const MIME_MAP = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.json': 'application/json',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.ts': 'text/typescript',
  '.tsx': 'text/tsx',
  '.jsx': 'text/jsx',
  '.txt': 'text/plain',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};

async function getFileDiff(workspace, relPath) {
  const full = safeResolveWorkspacePath(workspace, relPath);
  // HEAD includes staged and unstaged edits. New repositories have no HEAD yet.
  const head = await runGit(workspace, ['rev-parse', '--verify', 'HEAD']);
  const diffOut = head?.trim()
    ? await runGit(workspace, ['diff', '--no-color', '--unified=3', 'HEAD', '--', relPath])
    : ''; // Without a baseline, the current file is the complete addition.
  if (diffOut && diffOut.trim()) {
    const allLines = diffOut.replace(/\r\n/g, '\n').split('\n');
    const lines = allLines.slice(0, 600);
    const isAdded = allLines.some((l) => l.startsWith('new file mode'));
    const isDeleted = allLines.some((l) => l.startsWith('deleted file mode'));
    return {
      path: relPath,
      op: isAdded ? 'A' : isDeleted ? 'D' : 'M',
      isDiff: true,
      lines,
      truncated: allLines.length > lines.length,
      additions: allLines.filter(l => l.startsWith('+') && !l.startsWith('+++')).length,
      deletions: allLines.filter(l => l.startsWith('-') && !l.startsWith('---')).length,
    };
  }
  const status = await runGit(workspace, ['status', '--porcelain', '--', relPath]);
  const isUntracked = Boolean(status?.startsWith('??') || (!head?.trim() && status?.trim()));
  try {
    const st = await stat(full);
    if (!st.isFile()) throw new Error(`"${relPath}" is not a regular file`);
    if (st.size > 1024 * 1024) throw new Error(`"${relPath}" exceeds 1 MiB preview limit`);
    const raw = await readFile(full, 'utf8');
    const normalized = raw.replace(/\r\n/g, '\n');
    const allLines = normalized ? normalized.replace(/\n$/, '').split('\n') : [];
    const preview = allLines.slice(0, 300);
    return {
      path: relPath,
      op: isUntracked ? 'A' : 'M',
      isDiff: isUntracked,
      lines: isUntracked ? preview.map((line) => `+${line}`) : preview,
      truncated: allLines.length > preview.length,
      additions: isUntracked ? allLines.length : 0,
      deletions: 0,
    };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { path: relPath, op: 'D', isDiff: false, lines: [`(File not found on disk: ${relPath})`] };
  }
}

async function readWorkspaceFile(workspace, relPath) {
  const full = safeResolveWorkspacePath(workspace, relPath);
  const st = await stat(full);
  if (!st.isFile()) throw new Error(`"${relPath}" is not a file`);
  if (st.size > 1024 * 1024) {
    throw new Error(`File "${relPath}" exceeds 1 MiB preview limit (${st.size} bytes)`);
  }
  const content = await readFile(full, 'utf8');
  const ext = extname(full).toLowerCase();
  return {
    path: relPath,
    mime: MIME_MAP[ext] ?? 'text/plain',
    size: st.size,
    content,
  };
}

async function listGitChangedFiles(workspace) {
  const out = await runGit(workspace, ['-c', 'core.quotepath=false', 'status', '--porcelain']);
  if (!out) return [];
  const files = [];
  for (const rawLine of out.replace(/\r\n/g, '\n').split('\n')) {
    if (!rawLine.trim()) continue;
    const code = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim().replace(/^"|"$/g, '');
    if (filePath.includes(' -> ')) {
      filePath = filePath.split(' -> ').pop().trim().replace(/^"|"$/g, '');
    }
    if (!filePath || filePath.startsWith('.claw/') || filePath.startsWith('.clawminions/')) continue;
    let op = 'M';
    if (code.includes('?') || code.includes('A')) op = 'A';
    else if (code.includes('D')) op = 'D';
    files.push({ path: filePath, op });
  }
  return files;
}

const LAN_RUN_STATUSES = new Set(['running', 'idle', 'waiting', 'queued', 'pending', 'starting', 'asking', 'blocked', 'interrupted', 'stopped', 'completed', 'complete', 'failed', 'error']);
function projectLanSessionSnapshot(raw, runId) {
  const safeLabel = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max && /^[a-zA-Z0-9][a-zA-Z0-9 _.-]*$/.test(value) ? value : null;
  const safeName = (value, max) => {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > max || /[\x00-\x1f\x7f<>]/.test(trimmed)) return null;
    return trimmed;
  };
  const safeStatus = value => {
    const status = safeLabel(value, 48)?.toLowerCase();
    return status && LAN_RUN_STATUSES.has(status) ? status : null;
  };
  const rawMembers = raw?.minions ?? raw?.members;
  const values = Array.isArray(rawMembers) ? rawMembers : rawMembers && typeof rawMembers === 'object' ? Object.values(rawMembers) : [];
  const members = values.slice(0, 128).flatMap(member => {
    if (!member || typeof member !== 'object' || Array.isArray(member)) return [];
    const id = safeLabel(member.id ?? member.minionId ?? member.name, 64);
    if (!id) return [];
    return [{ id, name: safeName(member.name ?? id, 64) ?? id, status: safeStatus(member.status) }];
  });
  return { type: 'session_snapshot', runId: runId === '' ? '' : (safeLabel(runId, 128) ?? ''), status: safeStatus(raw?.status), members };
}

function slimStateForUi(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const slim = {
    ...(raw.runId !== undefined ? { runId: raw.runId } : {}),
    ...(raw.rootId !== undefined ? { rootId: raw.rootId } : {}),
    ...(raw.status !== undefined ? { status: raw.status } : {}),
    ...(raw.goal !== undefined ? { goal: raw.goal } : {}),
    ...(raw.output !== undefined ? { output: raw.output } : {}),
    ...(raw.question !== undefined ? { question: raw.question } : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    ...(raw.askingActor !== undefined ? { askingActor: raw.askingActor } : {}),
    ...(raw.interrupted !== undefined ? { interrupted: raw.interrupted } : {}),
    ...(raw.limits !== undefined ? { limits: raw.limits } : {}),
    ...(raw.budget !== undefined ? { budget: raw.budget } : {}),
    ...(raw.deadlockWakeups !== undefined ? { deadlockWakeups: raw.deadlockWakeups } : {}),
    ...(raw.waitStates !== undefined ? { waitStates: raw.waitStates } : {}),
    ...(raw.touchedByMinion !== undefined ? { touchedByMinion: raw.touchedByMinion } : {}),
    ...(raw.pendingMessages !== undefined ? { pendingMessages: raw.pendingMessages } : {}),
    ...(raw.usageByMinion !== undefined ? { usageByMinion: raw.usageByMinion } : {}),
    ...(raw.acceptanceGate !== undefined ? { acceptanceGate: raw.acceptanceGate } : {}),
  };
  const rawMinions = raw.minions ?? raw.members;
  if (Array.isArray(rawMinions)) {
    slim.minions = rawMinions.map((m) => {
      if (!m || typeof m !== 'object') return m;
      const { history: _h, compact: _c, ...rest } = m;
      return rest;
    });
  } else if (rawMinions && typeof rawMinions === 'object') {
    slim.minions = Object.values(rawMinions).map((m) => {
      if (!m || typeof m !== 'object') return m;
      const { history: _h, compact: _c, ...rest } = m;
      return rest;
    });
  }
  return slim;
}

const REPLAY_BATCH_SIZE = 500;
function emitEventsBatched(events, replay = true) {
  for (let i = 0; i < events.length; i += REPLAY_BATCH_SIZE) {
    emitFrame({ type: 'events_batch', events: events.slice(i, i + REPLAY_BATCH_SIZE), replay });
  }
}

async function replayRunEvents(runDir) {
  const eventsFile = resolve(runDir, 'events.jsonl');
  if (!existsSync(eventsFile)) return 0;
  const raw = await readFile(eventsFile, 'utf8');
  const parsed = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      parsed.push(JSON.parse(trimmed));
    } catch {
      /* ignore malformed trailing line */
    }
  }
  if (parsed.length > 0) {
    emitEventsBatched(parsed, true);
  }
  return parsed.length;
}

function sameWorkspace(a, b) {
  const na = resolve(a).replace(/[\\/]+$/, '');
  const nb = resolve(b).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function safeResolveRunDir(workspaceDir, runId, explicitDirectory) {
  const runsRoots = [
    resolve(workspaceDir, '.clawminions', 'runs'),
    resolve(workspaceDir, '.claw', 'runs'),
  ];
  const id = String(runId ?? '').trim();
  const candidate = explicitDirectory
    ? resolve(explicitDirectory)
    : (runsRoots.map(root => resolve(root, id)).find(dir => existsSync(dir)) ?? resolve(runsRoots[0], id));
  const inside = runsRoots.some(runsRoot => {
    const rel = relative(runsRoot, candidate);
    return rel && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes('/') && !rel.includes('\\');
  });
  if (!inside) {
    throw new Error(`Invalid run directory outside .clawminions/runs: "${candidate}"`);
  }
  return candidate;
}

const NON_CHAT_MODEL_RE = /(?:^|[-_/:])(embedding|embed|rerank|whisper|tts|dall-e|imagen|moderation|audio|transcribe|realtime|sora|veo)(?:$|[-_/:.0-9])/i;

function sanitizeProfileId(rawId) {
  const cleaned = String(rawId ?? '')
    .trim()
    .replace(/\.jsonc?$/i, '')
    .replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('配置 ID 不能为空，且只能包含字母、数字、中文、点、下划线或短横线');
  }
  return cleaned;
}

function defaultBaseUrlForProtocol(protocol) {
  switch (protocol) {
    case 'anthropic-messages':
      return 'https://api.anthropic.com/v1';
    case 'google-gemini':
      return 'https://generativelanguage.googleapis.com/v1beta';
    default:
      return 'https://api.openai.com/v1';
  }
}

function buildModelsEndpoints(rawBaseUrl, protocol) {
  const clean = (rawBaseUrl || defaultBaseUrlForProtocol(protocol)).trim().replace(/\/+$/, '');
  const stripped = clean
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/responses$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/models$/i, '');

  const candidates = [];
  const pushUnique = (u) => {
    if (u && !candidates.includes(u)) candidates.push(u);
  };

  if (protocol === 'google-gemini') {
    if (/\/v1(?:beta|alpha)?$/i.test(stripped)) {
      pushUnique(`${stripped}/models`);
    } else {
      pushUnique(`${stripped}/v1beta/models`);
      pushUnique(`${stripped}/models`);
    }
    return candidates;
  }

  if (protocol === 'anthropic-messages') {
    if (/\/v1$/i.test(stripped)) {
      pushUnique(`${stripped}/models`);
    } else {
      pushUnique(`${stripped}/v1/models`);
      pushUnique(`${stripped}/models`);
    }
    return candidates;
  }

  // OpenAI Chat / OpenAI Responses & compatible proxies
  if (/\/v\d+(?:alpha|beta)?$/i.test(stripped) || /\/openai$/i.test(stripped)) {
    pushUnique(`${stripped}/models`);
  } else {
    pushUnique(`${stripped}/v1/models`);
    pushUnique(`${stripped}/models`);
  }
  // Fallback: strip /anthropic or /openai compatibility suffix if present
  const rootStripped = stripped.replace(/\/(anthropic|openai|compatible-mode)$/i, '');
  if (rootStripped !== stripped) {
    pushUnique(`${rootStripped}/v1/models`);
  }
  return candidates;
}

function parseRemoteModelsPayload(json, protocol) {
  const rawList = Array.isArray(json?.data)
    ? json.data
    : Array.isArray(json?.models)
      ? json.models
      : Array.isArray(json)
        ? json
        : [];

  const byId = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    let id = '';
    if (typeof item.id === 'string' && item.id.trim()) id = item.id.trim();
    else if (typeof item.slug === 'string' && item.slug.trim()) id = item.slug.trim();
    else if (typeof item.name === 'string' && item.name.trim()) id = item.name.trim();
    if (!id) continue;
    if (protocol === 'google-gemini' && id.startsWith('models/')) {
      id = id.slice('models/'.length);
    }
    if (byId.has(id)) continue;

    const contextWindowTokens = Number(
      item.context_length ?? item.context_window ?? item.inputTokenLimit ?? item.max_context_length ?? 0,
    );
    const maxTokens = Number(
      item.max_output_tokens ?? item.outputTokenLimit ?? item.max_completion_tokens ?? 0,
    );
    const ownedBy =
      typeof item.owned_by === 'string' && item.owned_by.trim()
        ? item.owned_by.trim()
        : typeof item.displayName === 'string' && item.displayName.trim()
          ? item.displayName.trim()
          : null;

    byId.set(id, {
      id,
      ownedBy,
      isChat: !NON_CHAT_MODEL_RE.test(id),
      ...(Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0 ? { contextWindowTokens } : {}),
      ...(Number.isSafeInteger(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
    });
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function fetchRemoteModels(params, redactSecrets) {
  const protocol = String(params.protocol || 'openai-chat').trim();
  const baseUrl = String(params.baseUrl || '').trim();
  const rawApiKey = String(params.apiKey || '').trim();
  const apiKeyEnv = String(params.apiKeyEnv || '').trim();
  const resolvedKey = rawApiKey || (apiKeyEnv ? String(process.env[apiKeyEnv] || '').trim() : '');
  const extraHeaders = params.headers && typeof params.headers === 'object' && !Array.isArray(params.headers)
    ? params.headers
    : {};

  const endpoints = buildModelsEndpoints(baseUrl, protocol);
  let lastError = '无法连接到模型列表接口';

  for (const endpoint of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const headers = {
        Accept: 'application/json',
        ...Object.fromEntries(
          Object.entries(extraHeaders).filter(([, v]) => typeof v === 'string'),
        ),
      };
      let url = endpoint;
      if (protocol === 'google-gemini') {
        if (resolvedKey) headers['x-goog-api-key'] = resolvedKey;
      } else if (protocol === 'anthropic-messages') {
        headers['anthropic-version'] = headers['anthropic-version'] || '2023-06-01';
        if (resolvedKey) headers['x-api-key'] = resolvedKey;
      } else if (resolvedKey) {
        headers.Authorization = `Bearer ${resolvedKey}`;
      }

      const res = await fetch(url, { method: 'GET', headers, signal: controller.signal });
      const text = await res.text();
      if (!res.ok) {
        // Anthropic proxies sometimes require Authorization: Bearer instead of x-api-key
        if (protocol === 'anthropic-messages' && (res.status === 401 || res.status === 403) && resolvedKey) {
          const retryHeaders = { ...headers, Authorization: `Bearer ${resolvedKey}` };
          delete retryHeaders['x-api-key'];
          const retryRes = await fetch(url, { method: 'GET', headers: retryHeaders, signal: controller.signal });
          const retryText = await retryRes.text();
          if (retryRes.ok) {
            const parsed = JSON.parse(retryText);
            return { models: parseRemoteModelsPayload(parsed, protocol), endpointUsed: endpoint };
          }
        }
        const safeBody = redactSecrets ? redactSecrets(text.slice(0, 220), resolvedKey) : text.slice(0, 220);
        lastError = `HTTP ${res.status} (${endpoint}): ${safeBody || res.statusText}`;
        continue;
      }
      const parsed = JSON.parse(text);
      const models = parseRemoteModelsPayload(parsed, protocol);
      return { models, endpointUsed: endpoint };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      lastError = redactSecrets ? redactSecrets(msg, resolvedKey) : msg;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(lastError);
}

async function boot() {
  const { workspace, cliEntry } = parseCliArgs(process.argv.slice(2));
  const modulePath = resolveClawModulePath(cliEntry);
  const claw = await import(pathToFileURL(modulePath).href);

  if (typeof claw.main !== 'function') {
    throw new Error(`Resolved module ${modulePath} does not export main()`);
  }

  const desktopTuiHost = async (bridge) => {
    const { createLanServer, validateArtifactPath } = await import('./lan/index.mjs');
    const { networkInterfaces } = await import('node:os');
    let lan, lanReady, lanSession;
    let lanEvents = [];
    const artifactPaths = new Set();
    const artifactsByRun = new Map();
    const recordRunArtifact = (runIdKey, rawPath) => {
      const normalized = String(rawPath ?? '').replaceAll('\\', '/').trim();
      if (!isSafeLanWorkspacePath(normalized)) return;
      artifactPaths.add(normalized);
      if (runIdKey) {
        let set = artifactsByRun.get(runIdKey);
        if (!set) { set = new Set(); artifactsByRun.set(runIdKey, set); }
        set.add(normalized);
      }
    };
    const recordStateArtifacts = (stateObj, runIdKey) => {
      const collected = new Set();
      if (stateObj && typeof stateObj === 'object' && stateObj.touchedByMinion && typeof stateObj.touchedByMinion === 'object') {
        for (const files of Object.values(stateObj.touchedByMinion)) {
          if (!Array.isArray(files)) continue;
          for (const rawPath of files) {
            if (typeof rawPath !== 'string') continue;
            const normalized = rawPath.replaceAll('\\', '/').trim();
            if (isSafeLanWorkspacePath(normalized)) {
              recordRunArtifact(runIdKey, normalized);
              collected.add(normalized);
            }
          }
        }
      }
      return collected;
    };
    const sessionId = () => basename(bridge.runDir || '') || '';
    const redact = value => {
      if (typeof value === 'string') {
        let text = value
          .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[redacted]')
          .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g, '[redacted]')
          .replace(/([?&](?:api[_-]?key|key|access_token|token)=)[^&\s"']+/gi, '$1[redacted]')
          .replace(/("(?:authorization|api[_-]?key|x-api-key|x-goog-api-key)"\s*:\s*")[^"]+"/gi, '$1[redacted]"');
        const maskConfiguredSecrets = object => {
          if (!object || typeof object !== 'object') return;
          for (const [key, child] of Object.entries(object)) {
            if (/api.?key|authorization|password|secret|token/i.test(key) && typeof child === 'string' && child.length >= 4) text = text.split(child).join('[redacted]');
            else if (child && typeof child === 'object') maskConfiguredSecrets(child);
          }
        };
        maskConfiguredSecrets(bridge.models);
        for (const [key, secret] of Object.entries(process.env)) if (/key|token|secret|password/i.test(key) && secret && secret.length >= 8) text = text.split(secret).join('[redacted]');
        return text;
      }
      if (Array.isArray(value)) return value.map(redact);
      if (!value || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => !/api.?key|authorization|password|secret|headers|environment|^env$|instructions|capabilities|models|profiles/i.test(key)).map(([key, child]) => [key, redact(child)]));
    };
    const isSafeLanWorkspacePath = rawPath => {
      if (typeof rawPath !== 'string') return false;
      const p = rawPath.replaceAll('\\', '/').trim();
      if (!p || p.length > 1024 || /[:\x00-\x1f]/.test(p) || p.startsWith('/')) return false;
      const parts = p.split('/');
      if (parts.some(part => !part || part === '..' || part.startsWith('.') || /^(?:node_modules|\.claw|\.clawminions|models|credentials?|secrets?)$/i.test(part))) return false;
      if (/(?:^|\/)(?:\.env(?:\.[^/]+)?|[^/]*\.(?:pem|key|p12|pfx|keystore|jks)|[^/]*(?:credential|secret)[^/]*|id_(?:rsa|ed25519|ecdsa))$/i.test(p)) return false;
      return true;
    };
    const safeEvent = (event, fallbackRunId) => {
      const data = event.data ?? {};
      const evRunId = (typeof event.runId === 'string' && event.runId.trim()) ? event.runId.trim() : (fallbackRunId || undefined);
      if (event.type.startsWith('tool.')) {
        const toolName = String(data.name ?? data.tool ?? '');
        let artifactPath;
        let argsPreview;
        let recipients;
        let queued;
        try {
          const args = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : data.arguments;
          if (/^(workspace\.)?(write|edit)$/.test(toolName) && typeof args?.path === 'string') {
            const path = args.path.replaceAll('\\', '/');
            if (isSafeLanWorkspacePath(path)) {
              if (event.type === 'tool.complete') {
                recordRunArtifact(evRunId, path);
                artifactPath = path;
              }
              argsPreview = path;
            }
          } else if (/^(workspace\.)?(read|list|ls|search)$/.test(toolName)) {
            if (typeof args?.path === 'string') {
              const p = args.path.replaceAll('\\', '/');
              if (isSafeLanWorkspacePath(p)) {
                const range = args.startLine ? `:${String(args.startLine)}${args.endLine ? '-' + String(args.endLine) : ''}` : '';
                argsPreview = `${p}${range}`;
              }
            } else if (typeof args?.pattern === 'string') {
              argsPreview = redact(`/${String(args.pattern).slice(0, 48)}/`);
            }
          } else if (/^(workspace\.)?shell$/.test(toolName) && typeof args?.command === 'string') {
            const firstToken = args.command.trim().split(/\s+/)[0] ?? '';
            if (firstToken && /^[a-zA-Z0-9._/-]{1,32}$/.test(firstToken)) argsPreview = firstToken;
          } else if (/^(org\.)?send$/.test(toolName) && args && typeof args === 'object') {
            const rawTo = typeof args.to === 'string' ? [args.to] : (Array.isArray(args.to) ? args.to : []);
            const cleanTo = rawTo.filter(x => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(x));
            if (cleanTo.length) {
              argsPreview = `→ ${cleanTo.length === 1 ? cleanTo[0] : `[${cleanTo.join(', ')}]`}`;
              recipients = cleanTo;
              if (event.type === 'tool.complete') queued = true;
            }
          } else if (/^(org\.)?(spawn|spawn_team|configure|wait|retire)$/.test(toolName) && args && typeof args === 'object') {
            if (Array.isArray(args.members)) argsPreview = `${args.members.length} members${args.stepBack === true ? ' · stepBack' : ''}`;
            else if (typeof args.name === 'string') argsPreview = String(args.name).slice(0, 48);
            else if (typeof args.targetId === 'string') argsPreview = String(args.targetId).slice(0, 48);
          }
        } catch { /* No structured evidence means no preview/file access. */ }
        const rawErr = event.type === 'tool.error' && typeof data.error === 'string'
          ? redact(data.error).slice(0, 220)
          : undefined;
        return {
          type: event.type,
          timestamp: event.timestamp,
          ts: event.ts,
          runId: evRunId,
          minionId: event.minionId,
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          data: {
            name: toolName,
            toolCallId: data.toolCallId,
            ...(typeof data.exitCode === 'number' ? { exitCode: data.exitCode } : {}),
            ...(artifactPath ? { artifactPath } : {}),
            ...(argsPreview ? { argsPreview } : {}),
            ...(recipients ? { recipients } : {}),
            ...(queued ? { queued: true } : {}),
            ...(rawErr ? { error: rawErr } : {}),
          },
        };
      }
      const allowed = ['goal','initialMessage','reasoning','message','continuedFromPhase','name','parentId','spawnedBy','status','recipientStatus','pending','targets','reported','mode','reason','question','mergedQuestion','answer','interrupted','content','output','delta','kind','requestId','step','durationMs','usage','targetId','to','from','actorId','leftId','rightId','contacts','writablePaths','touchedFiles','start','briefPreview','fields','settledBy','stillActive','failures','count','requiredFiles','protectedPaths','command','cleared','activated','snapshotId','detail','used','maxTokens','warnTokens','exhausted','wakeup','waitFor','waitMode','resumedFrom','position','active','limit','limits'];
      const clean = {};
      for (const key of allowed) if (data[key] !== undefined) clean[key] = data[key];
      if (clean.touchedFiles !== undefined) {
        const rawTouched = Array.isArray(clean.touchedFiles)
          ? clean.touchedFiles
          : typeof clean.touchedFiles === 'string'
            ? clean.touchedFiles.split(',').map(s => s.trim())
            : [];
        const safeTouched = rawTouched
          .filter(x => typeof x === 'string' && !/^\+\d+\s+more$/i.test(x))
          .map(x => x.replaceAll('\\', '/').trim())
          .filter(isSafeLanWorkspacePath);
        for (const p of safeTouched) recordRunArtifact(evRunId, p);
        if (safeTouched.length) clean.touchedFiles = safeTouched;
        else delete clean.touchedFiles;
      }
      if (/error|retry/.test(event.type)) {
        clean.error = typeof data.error === 'string' && data.error.trim()
          ? redact(data.error.trim()).slice(0, 240)
          : 'Execution failed; inspect details on desktop';
        if (typeof data.attempt === 'number') clean.attempt = data.attempt;
        if (typeof data.maxRetries === 'number') clean.maxRetries = data.maxRetries;
        if (typeof data.delayMs === 'number') clean.delayMs = data.delayMs;
      }
      return redact({
        type: event.type,
        timestamp: event.timestamp,
        ts: event.ts,
        runId: evRunId,
        minionId: event.minionId,
        ...(event.ephemeral === true ? { ephemeral: true } : {}),
        ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        ...(event.usage !== undefined ? { usage: event.usage } : {}),
        data: clean,
      });
    };
    const projectLanModels = models => {
      if (!models || typeof models !== 'object' || Array.isArray(models)) return {};
      const out = {};
      for (const [alias, cfg] of Object.entries(models)) {
        if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
        const clean = {};
        for (const key of ['description', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion', 'contextWindowTokens', 'maxTokens']) {
          if (cfg[key] !== undefined) clean[key] = typeof cfg[key] === 'string' ? redact(cfg[key]) : cfg[key];
        }
        out[alias] = clean;
      }
      return out;
    };
    const projectLanModelEntry = entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
      const out = {};
      const hasKey = typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0;
      for (const key of ['model', 'protocol', 'description', 'baseUrl', 'apiKeyEnv', 'contextWindowTokens', 'maxTokens', 'thinkingLevel', 'thinkingField', 'stream', 'inputCostPerMillion', 'cachedInputCostPerMillion', 'cacheWriteCostPerMillion', 'outputCostPerMillion']) {
        if (entry[key] !== undefined) out[key] = typeof entry[key] === 'string' ? redact(entry[key]) : entry[key];
      }
      if (hasKey) out.hasApiKey = true;
      return out;
    };
    const projectLanProfiles = profiles => {
      if (!Array.isArray(profiles)) return [];
      return profiles
        .filter(p => p && typeof p === 'object' && !Array.isArray(p) && typeof p.id === 'string')
        .map(p => ({
          id: p.id,
          name: typeof p.name === 'string' ? redact(p.name) : p.id,
          ...(typeof p.description === 'string' ? { description: redact(p.description) } : {}),
          source: p.source === 'project' || p.source === 'config' ? p.source : 'global',
          defaultModel: typeof p.defaultModel === 'string' ? p.defaultModel : '',
          aliases: Array.isArray(p.aliases) ? p.aliases.filter(a => typeof a === 'string') : [],
          ...(p.models && typeof p.models === 'object' && !Array.isArray(p.models)
            ? { models: Object.fromEntries(Object.entries(p.models).map(([k, v]) => [k, projectLanModelEntry(v)])) }
            : {}),
          ready: Boolean(p.ready),
          missingEnv: Array.isArray(p.missingEnv) ? p.missingEnv.filter(x => typeof x === 'string') : [],
          active: Boolean(p.active),
        }));
    };
    const projectLanRawProfilePayload = payload => {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
      const raw = payload.raw && typeof payload.raw === 'object' && !Array.isArray(payload.raw) ? payload.raw : {};
      const rawModels = raw.models && typeof raw.models === 'object' && !Array.isArray(raw.models) ? raw.models : {};
      const topHasKey = typeof raw.apiKey === 'string' && raw.apiKey.trim().length > 0;
      const anyAliasKey = Object.values(rawModels).some(entry => entry && typeof entry === 'object' && typeof entry.apiKey === 'string' && entry.apiKey.trim().length > 0);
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
    const projectLanResources = res => {
      if (!res || typeof res !== 'object' || Array.isArray(res)) return null;
      return {
        ...(typeof res.activeProfileId === 'string' ? { activeProfileId: res.activeProfileId } : {}),
        ...(typeof res.activeProfileName === 'string' ? { activeProfileName: redact(res.activeProfileName) } : {}),
        plugins: Array.isArray(res.plugins)
          ? res.plugins.filter(p => p && typeof p === 'object').map(p => ({
              id: String(p.id ?? ''),
              name: String(p.name ?? p.id ?? ''),
              source: p.source === 'project' || p.source === 'cli' ? p.source : 'global',
              enabled: Boolean(p.enabled),
              ...(typeof p.error === 'string' ? { error: redact(p.error) } : {}),
            }))
          : [],
        mcp: Array.isArray(res.mcp)
          ? res.mcp.filter(m => m && typeof m === 'object').map(m => ({
              name: String(m.name ?? ''),
              connected: Boolean(m.connected),
              toolCount: typeof m.toolCount === 'number' && Number.isFinite(m.toolCount) ? m.toolCount : 0,
              source: m.source === 'project' || m.source === 'config' ? m.source : 'global',
              enabled: Boolean(m.enabled),
              ...(typeof m.error === 'string' ? { error: redact(m.error) } : {}),
            }))
          : [],
        skills: Array.isArray(res.skills)
          ? res.skills.filter(s => s && typeof s === 'object').map(s => ({
              name: String(s.name ?? ''),
              description: typeof s.description === 'string' ? redact(s.description) : '',
              source: s.source === 'project' ? 'project' : 'global',
              enabled: Boolean(s.enabled),
              ...(typeof s.disableModelInvocation === 'boolean' ? { disableModelInvocation: s.disableModelInvocation } : {}),
            }))
          : [],
        warnings: Array.isArray(res.warnings) ? res.warnings.filter(w => typeof w === 'string').map(redact) : [],
      };
    };
    const projectLanCompactSettings = cfg => {
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return null;
      const sameFile = Boolean(cfg.globalFile && cfg.projectFile && cfg.globalFile === cfg.projectFile);
      return {
        global: cfg.global ?? { enabled: true, thresholdPercent: 90, maxRequests: 0 },
        project: cfg.project ?? {},
        globalFile: 'global',
        projectFile: sameFile ? 'global' : 'project',
      };
    };
    const projectLanRecentRuns = runs => {
      if (!Array.isArray(runs)) return [];
      const projected = [];
      for (const run of runs) {
        if (!run || typeof run !== 'object' || Array.isArray(run)) continue;
        const runId = typeof run.runId === 'string' ? run.runId.trim() : '';
        if (!runId) continue;
        const item = {
          runId,
          goal: typeof run.goal === 'string' ? redact(run.goal) : '',
          status: typeof run.status === 'string' ? run.status : 'idle',
          updatedAt: typeof run.updatedAt === 'string' ? run.updatedAt : '',
        };
        if (typeof run.totalTokens === 'number' && Number.isFinite(run.totalTokens)) item.totalTokens = run.totalTokens;
        if (typeof run.minions === 'number' && Number.isFinite(run.minions)) item.minions = run.minions;
        projected.push(item);
      }
      return projected;
    };
    const broadcastRunsUpdated = async () => {
      const recentRuns = await refreshLanRecentRuns(false);
      const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      lan?.publish({ type: 'runs_updated', recentRuns, runningRunIds });
      return recentRuns;
    };
    const refreshLanRecentRuns = async (publish = false) => {
      const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
      const projected = projectLanRecentRuns(runs);
      if (lanReady) {
        lanReady.payload.runDir = bridge.runDir;
        lanReady.payload.recentRuns = projected;
        if (publish) {
          lan?.publish(lanReady);
          const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
          lan?.publish({ type: 'runs_updated', recentRuns: projected, runningRunIds });
        }
      }
      return projected;
    };
    const readEventsFile = async (dir, fallbackRunId) => {
      const eventsFile = resolve(dir, 'events.jsonl');
      if (!existsSync(eventsFile)) return [];
      const raw = await readFile(eventsFile, 'utf8').catch(() => '');
      if (!raw) return [];
      const parsed = [];
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const item = JSON.parse(trimmed);
          if (item && typeof item === 'object' && typeof item.type === 'string') {
            parsed.push(item.runId ? item : { ...item, runId: fallbackRunId });
          }
        } catch {
          /* ignore malformed trailing line */
        }
      }
      return parsed;
    };
    const loadRawRunSnapshot = async (rawRunId) => {
      const targetRunId = String(rawRunId ?? '').trim();
      if (!targetRunId || targetRunId === 'latest' || targetRunId === '.' || targetRunId === '..') {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      if (typeof bridge.getRunSnapshot === 'function') {
        return await bridge.getRunSnapshot(targetRunId);
      }
      const liveEvents = bridge.getSessionReplayEvents ? bridge.getSessionReplayEvents(targetRunId) : undefined;
      const runningIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      let resolvedDir = '';
      try {
        resolvedDir = safeResolveRunDir(bridge.workspace, targetRunId, '');
      } catch {
        if (typeof claw.resolveRunDirectory === 'function') {
          resolvedDir = await claw.resolveRunDirectory(targetRunId, bridge.workspace).catch(() => '');
        }
      }
      let diskState;
      if (resolvedDir && existsSync(join(resolvedDir, 'state.json'))) {
        try {
          diskState = JSON.parse(await readFile(join(resolvedDir, 'state.json'), 'utf8'));
        } catch { /* ignore */ }
      }
      const events = liveEvents ?? (resolvedDir ? await readEventsFile(resolvedDir, targetRunId) : []);
      if (!liveEvents && !diskState && events.length === 0) {
        const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
        if (!runs.some(r => r.runId === targetRunId)) {
          throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      }
      const normalizedState = diskState && diskState.status === 'running' && !runningIds.includes(targetRunId)
        ? { ...diskState, status: 'stopped' }
        : diskState;
      return {
        runId: targetRunId,
        runDir: resolvedDir,
        ...(normalizedState ? { state: normalizedState } : {}),
        events,
        running: runningIds.includes(targetRunId),
      };
    };
    const buildLanRunsMeta = async () => {
      const recentRuns = await refreshLanRecentRuns(false);
      const runningRunIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      const profiles = bridge.listModelProfiles ? projectLanProfiles(bridge.listModelProfiles()) : (lanReady?.payload?.profiles ?? []);
      const limits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : (lanReady?.payload?.limits ?? {});
      const resources = bridge.getResourceStatus ? projectLanResources(bridge.getResourceStatus()) : (lanReady?.payload?.resources ?? null);
      const models = projectLanModels(bridge.models);
      return {
        projectName: lanReady?.payload?.projectName ?? (basename(bridge.workspace) || bridge.workspace),
        appVersion: bridge.appVersion ?? claw.APP_VERSION ?? '0.2.0',
        recentRuns,
        runningRunIds,
        models,
        profiles,
        limits,
        resources,
      };
    };
    const buildLanRunSnapshot = async (targetRunId) => {
      const runs = bridge.listRecentRuns ? await bridge.listRecentRuns().catch(() => []) : [];
      const runningIds = bridge.listActiveRunIds ? bridge.listActiveRunIds() : [];
      const known = runs.some(r => r.runId === targetRunId) || runningIds.includes(targetRunId) || sessionId() === targetRunId;
      if (!known) {
        let onDisk = false;
        try { onDisk = existsSync(safeResolveRunDir(bridge.workspace, targetRunId, '')); } catch { onDisk = false; }
        if (!onDisk) {
          throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
        }
      }
      const raw = await loadRawRunSnapshot(targetRunId);
      const safeEvents = Array.isArray(raw.events) ? raw.events.map(ev => safeEvent(ev, raw.runId)) : [];
      const fromState = recordStateArtifacts(raw.state, raw.runId);
      const fromEvents = artifactsByRun.get(raw.runId) ?? new Set();
      const touchedFiles = [...new Set([...fromState, ...fromEvents])].sort();
      return {
        runId: raw.runId,
        state: projectLanSessionSnapshot(raw.state ?? {}, raw.runId),
        events: safeEvents,
        touchedFiles,
        running: Boolean(raw.running),
      };
    };
    const MAX_LAN_HISTORY_FRAMES = 2500;
    captureLanFrame = frame => {
      let safe;
      if (frame.type === 'ready') {
        const p = frame.payload;
        lanSession ??= projectLanSessionSnapshot({}, sessionId());
        lanReady = {
          type: 'ready',
          payload: {
            projectName: p.projectName,
            runDir: p.runDir,
            appVersion: bridge.appVersion ?? claw.APP_VERSION ?? '0.2.0',
            models: projectLanModels(p.models),
            profiles: projectLanProfiles(p.profiles),
            limits: p.limits,
            resources: projectLanResources(p.resources),
            recentRuns: projectLanRecentRuns(p.recentRuns),
          },
        };
        safe = lanReady;
      } else if (frame.type === 'models_updated') {
        const nextModels = projectLanModels(frame.models);
        const nextProfiles = projectLanProfiles(frame.profiles);
        const nextResources = frame.resources !== undefined ? projectLanResources(frame.resources) : undefined;
        if (lanReady) {
          lanReady.payload.models = nextModels;
          if (frame.profiles !== undefined) lanReady.payload.profiles = nextProfiles;
          if (frame.limits !== undefined) lanReady.payload.limits = frame.limits;
          if (nextResources !== undefined) lanReady.payload.resources = nextResources;
        }
        safe = {
          type: 'models_updated',
          models: nextModels,
          ...(frame.profiles !== undefined ? { profiles: nextProfiles } : {}),
          ...(frame.limits !== undefined ? { limits: frame.limits } : {}),
          ...(nextResources !== undefined ? { resources: nextResources } : {}),
        };
      } else if (frame.type === 'session_reset') {
        lanEvents = []; artifactPaths.clear();
        if (lanReady) lanReady.payload.runDir = frame.runDir;
        lanSession = projectLanSessionSnapshot({}, basename(frame.runDir || '') || '');
        safe = { type: 'session_reset', runDir: frame.runDir };
      } else if (frame.type === 'event') {
        const evRunId = (typeof frame.event?.runId === 'string' && frame.event.runId.trim()) ? frame.event.runId.trim() : (sessionId() || undefined);
        safe = { type: 'event', ...(evRunId ? { runId: evRunId } : {}), event: safeEvent(frame.event, evRunId), ...(frame.replay ? { replay: true } : {}) };
        if (frame.event?.ephemeral !== true && frame.event?.type !== 'model.delta') {
          lanEvents.push(safe);
          if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
        }
      } else if (frame.type === 'events_batch') {
        const batchRunId = frame.events.find(ev => typeof ev?.runId === 'string' && ev.runId.trim())?.runId?.trim() || sessionId() || undefined;
        const persistent = frame.events.filter(ev => ev?.ephemeral !== true && ev?.type !== 'model.delta');
        safe = { type: 'events_batch', ...(batchRunId ? { runId: batchRunId } : {}), events: frame.events.map(ev => safeEvent(ev, batchRunId)), ...(frame.replay ? { replay: true } : {}) };
        if (persistent.length > 0) {
          lanEvents.push({ type: 'events_batch', ...(batchRunId ? { runId: batchRunId } : {}), events: persistent.map(ev => safeEvent(ev, batchRunId)), ...(frame.replay ? { replay: true } : {}) });
          if (lanEvents.length > MAX_LAN_HISTORY_FRAMES) lanEvents.splice(0, lanEvents.length - MAX_LAN_HISTORY_FRAMES);
        }
      } else if (frame.type === 'background_runs') safe = frame;
      else if (frame.type === 'bridge_error') safe = { type: 'bridge_error', error: '执行失败，请在电脑端查看详情' };
      // Arbitrary state/configuration is never forwarded; safe events rebuild the view.
      if (safe) lan?.publish(safe, safe.runId);
    };
    const assertArtifact = async path => {
      const normalized = String(path ?? '').replaceAll('\\', '/');
      if (!artifactPaths.has(normalized) && !artifactPaths.has(path)) throw new Error('Artifact is not recorded in the current session');
      if (!isSafeLanWorkspacePath(normalized)) throw new Error('Private configuration is not available on mobile');
      await validateArtifactPath(bridge.workspace, normalized);
      const root = await realpath(bridge.workspace);
      const resolvedPath = await realpath(safeResolveWorkspacePath(root, normalized));
      const resolvedRelative = relative(root, resolvedPath).replaceAll('\\', '/');
      if (resolvedRelative !== normalized) throw new Error('Artifact aliases and symlinks are not available on mobile');
      return normalized;
    };
    const hasGlobalRunHooks = typeof bridge.onRunEvent === 'function';
    const unsubEvent = hasGlobalRunHooks
      ? bridge.onRunEvent((event) => {
          const evRunId = (typeof event?.runId === 'string' && event.runId.trim()) ? event.runId.trim() : (sessionId() || undefined);
          const isFocused = !evRunId || !sessionId() || evRunId === sessionId();
          const stamped = evRunId && event.runId !== evRunId ? { ...event, runId: evRunId } : event;
          if (isFocused) {
            emitFrame({ type: 'event', ...(evRunId ? { runId: evRunId } : {}), event: stamped });
          } else {
            rawStdoutWrite(`${JSON.stringify({ type: 'event', runId: evRunId, event: stamped })}\n`);
            const safe = { type: 'event', runId: evRunId, event: safeEvent(stamped, evRunId) };
            lan?.publish(safe, evRunId);
          }
        })
      : bridge.onEvent((event) => {
          emitFrame({ type: 'event', event });
        });
    const unsubState = typeof bridge.onRunState === 'function'
      ? bridge.onRunState((stateRunId, state) => {
          const uiState = slimStateForUi(state);
          recordStateArtifacts(uiState, stateRunId);
          const isFocused = !stateRunId || !sessionId() || stateRunId === sessionId();
          const projected = projectLanSessionSnapshot(uiState, stateRunId);
          if (isFocused) {
            emitFrame({ type: 'state', runId: stateRunId, state: uiState });
            lanSession = projected;
          } else {
            rawStdoutWrite(`${JSON.stringify({ type: 'state', runId: stateRunId, state: uiState })}\n`);
          }
          lan?.publish(projected, stateRunId);
        })
      : bridge.onState((state) => {
          const uiState = slimStateForUi(state);
          const curId = sessionId();
          recordStateArtifacts(uiState, curId);
          emitFrame({ type: 'state', state: uiState });
          lanSession = projectLanSessionSnapshot(uiState, curId);
          lan?.publish(lanSession, curId);
        });
    const unsubActiveRuns = bridge.onActiveRunsChange
      ? bridge.onActiveRunsChange((runningRunIds) => {
          emitFrame({ type: 'background_runs', runningRunIds });
          void broadcastRunsUpdated().catch(() => {});
        })
      : () => {};

    const buildSnapshot = async () => {
      const [recentRuns, gitFiles] = await Promise.all([
        bridge.listRecentRuns ? bridge.listRecentRuns().catch(() => []) : Promise.resolve([]),
        listGitChangedFiles(bridge.workspace).catch(() => []),
      ]);
      const globalDir = typeof claw.getGlobalClawDir === 'function' ? claw.getGlobalClawDir() : '';
      const projectDir = typeof claw.getProjectClawDir === 'function' ? claw.getProjectClawDir(bridge.workspace) : '';
      const serializePluginCommands = () =>
        bridge.listPluginCommands
          ? bridge.listPluginCommands().map((c) => ({
              name: c.name,
              ...(c.aliases?.length ? { aliases: [...c.aliases] } : {}),
              description: c.description,
              ...(c.argHint ? { argHint: c.argHint } : {}),
            }))
          : [];

      return {
        workspace: bridge.workspace,
        projectName: basename(bridge.workspace) || bridge.workspace,
        runDir: bridge.runDir,
        globalModelsDir: globalDir ? join(globalDir, 'models') : '',
        projectModelsDir: projectDir ? join(projectDir, 'models') : '',
        models: bridge.models,
        profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
        limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : {},
        resources: bridge.getResourceStatus ? bridge.getResourceStatus() : null,
        pluginCommands: serializePluginCommands(),
        recentRuns,
        runningRunIds: bridge.listActiveRunIds ? bridge.listActiveRunIds() : [],
        gitFiles,
      };
    };

    emitFrame({ type: 'ready', payload: await buildSnapshot() });

    await new Promise((resolveHost) => {
      const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        rl.close();
        process.stdin.pause();
        process.stdin.unref();
        unsubEvent();
        unsubState();
        unsubActiveRuns();
        captureLanFrame = () => {};
        void lan?.stop();
        resolveHost();
      };

      rl.on('close', finish);

      const handleRpc = async (msg, remote = false) => {
        const { id, method, params = {} } = msg;
        try {
          let result;
          switch (method) {
            case 'getLanStatus':
              result = lanStatus(); break;
            case 'startLan':
              await refreshLanRecentRuns(false);
              await lan.start(); result = lanStatus(); break;
            case 'stopLan':
              await lan.stop(); result = lanStatus(); break;
            case 'rotateLanPairing':
              lan.rotatePairing(); result = lanStatus(); break;
            case 'revokeLanClient':
              lan.revoke(String(params.clientId ?? '')); result = lanStatus(); break;
            case 'ping':
              result = { ok: true };
              break;
            case 'getSnapshot':
              result = await buildSnapshot();
              break;
            case 'getRunSnapshot': {
              const raw = await loadRawRunSnapshot(params.runId ?? params.runIdOrDir);
              result = {
                runId: raw.runId,
                runDir: raw.runDir,
                ...(raw.state ? { state: slimStateForUi(raw.state) } : {}),
                events: raw.events,
                running: Boolean(raw.running),
              };
              break;
            }
            case 'startGoal': {
              if (!bridge.startGoal) throw new Error('startGoal unavailable');
              if (typeof params.goal !== 'string' || !params.goal.trim() || params.goal.length > 20000) throw new Error('Invalid goal');
              const detached = remote || params.detached === true;
              const createdRunId = await bridge.startGoal(params.goal.trim(), detached ? { detached: true } : undefined);
              const resolvedRunId = typeof createdRunId === 'string' && createdRunId ? createdRunId : sessionId();
              result = { ok: true, ...(resolvedRunId ? { runId: resolvedRunId } : {}), ...(bridge.runDir ? { runDir: bridge.runDir } : {}) };
              break;
            }
            case 'startNewSession':
              if (!bridge.startNewSession) throw new Error('startNewSession unavailable');
              if (params.goal !== undefined && (typeof params.goal !== 'string' || params.goal.length > 20000)) throw new Error('Invalid goal');
              emitFrame({ type: 'session_reset', runDir: '' });
              await bridge.startNewSession(typeof params.goal === 'string' && params.goal.trim() ? params.goal.trim() : undefined);
              result = { ok: true }; break;
            case 'replyQuestion': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              // Acknowledge submission without blocking on the full resumed LLM turn.
              void Promise.resolve(bridge.replyQuestion(String(params.answer ?? ''), targetRunId)).catch((err) => {
                emitFrame({ type: 'bridge_error', error: err instanceof Error ? err.message : String(err) });
              });
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'continueRun': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              const detached = remote || params.detached === true || Boolean(targetRunId);
              // The host promise covers the entire turn; acknowledge submission without
              // keeping the composer locked until the model finishes replying.
              void bridge.continueRun(
                String(params.followUp ?? ''),
                {
                  ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
                  ...(params.targetId ? { targetId: String(params.targetId) } : {}),
                  ...(targetRunId ? { runId: targetRunId } : {}),
                  ...(detached ? { detached: true } : {}),
                },
              ).catch((err) => {
                emitFrame({ type: 'bridge_error', error: err instanceof Error ? err.message : String(err) });
              });
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'sendFromUser': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              bridge.sendFromUser(
                String(params.content ?? ''),
                params.targetId ? String(params.targetId) : undefined,
                targetRunId,
              );
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'stop': {
              const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
              bridge.stop(params.reason ? String(params.reason) : 'Stopped by user', targetRunId);
              result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
              break;
            }
            case 'listRecentRuns':
              result = bridge.listRecentRuns ? await bridge.listRecentRuns() : [];
              break;
            case 'listWorkspacesRuns': {
              const rawList = Array.isArray(params.workspaces) ? params.workspaces : [];
              const unique = [];
              const seen = new Set();
              for (const item of [bridge.workspace, ...rawList]) {
                if (typeof item !== 'string' || !item.trim()) continue;
                const normalized = resolve(item.trim());
                const key = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
                if (seen.has(key)) continue;
                seen.add(key);
                unique.push(normalized);
              }
              const groups = await Promise.all(
                unique.map(async (wsPath) => {
                  const runs =
                    typeof claw.listRecentRuns === 'function'
                      ? await claw.listRecentRuns(wsPath).catch(() => [])
                      : wsPath === bridge.workspace && bridge.listRecentRuns
                        ? await bridge.listRecentRuns().catch(() => [])
                        : [];
                  return {
                    workspace: wsPath,
                    name: basename(wsPath) || wsPath,
                    runs,
                  };
                }),
              );
              result = groups;
              break;
            }
            case 'switchSessionToRun': {
              if (!bridge.switchSessionToRun) throw new Error('switchSessionToRun unavailable');
              const runIdOrDir = String(params.runIdOrDir ?? 'latest');
              // Fast path: session is already live in memory (zero disk reads, zero interruption)
              const liveEvents = bridge.getSessionReplayEvents
                ? bridge.getSessionReplayEvents(runIdOrDir)
                : undefined;
              if (liveEvents) {
                emitFrame({ type: 'session_reset', runDir: '' });
                if (liveEvents.length > 0) emitEventsBatched(liveEvents, true);
                await bridge.switchSessionToRun(runIdOrDir);
                result = { ok: true, runDir: bridge.runDir };
                break;
              }
              let resolvedDir = '';
              if (typeof claw.resolveRunDirectory === 'function') {
                resolvedDir = await claw.resolveRunDirectory(runIdOrDir, bridge.workspace).catch(() => '');
              }
              emitFrame({ type: 'session_reset', runDir: resolvedDir });
              if (resolvedDir) {
                await replayRunEvents(resolvedDir);
              }
              await bridge.switchSessionToRun(runIdOrDir);
              result = { ok: true, runDir: bridge.runDir || resolvedDir };
              break;
            }
            case 'deleteRun': {
              const targetWorkspace = typeof params.workspace === 'string' && params.workspace.trim()
                ? resolve(params.workspace.trim())
                : bridge.workspace;
              const runId = String(params.runId ?? '').trim();
              const explicitDir = typeof params.directory === 'string' && params.directory.trim()
                ? params.directory.trim()
                : '';
              const targetDir = safeResolveRunDir(targetWorkspace, runId, explicitDir);
              let wasActive = false;
              if (sameWorkspace(targetWorkspace, bridge.workspace) && bridge.stopSession) {
                wasActive = await bridge.stopSession(runId || targetDir, 'Session deleted');
              }
              if (existsSync(targetDir)) {
                await rm(targetDir, { recursive: true, force: true });
              }
              // Clear latest.json if it referenced the deleted run (unified or legacy layout)
              for (const latestFile of [
                join(targetWorkspace, '.clawminions', 'latest.json'),
                join(targetWorkspace, '.claw', 'latest.json'),
              ]) {
                if (!existsSync(latestFile)) continue;
                try {
                  const latest = JSON.parse(await readFile(latestFile, 'utf8'));
                  const latestMatch =
                    (runId && latest?.runId === runId) ||
                    (typeof latest?.directory === 'string' && sameWorkspace(latest.directory, targetDir));
                  if (latestMatch) {
                    await unlink(latestFile).catch(() => {});
                  }
                } catch {
                  /* ignore corrupt latest.json */
                }
              }
              if (wasActive) {
                emitFrame({ type: 'session_reset', runDir: '' });
              }
              result = { ok: true, wasActive };
              break;
            }
            case 'listModelProfiles':
              result = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              break;
            case 'getModelProfileRaw': {
              const id = String(params.id ?? '').trim();
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const found = profiles.find((p) => p.id === id);
              if (!found) throw new Error(`未找到配置 "${id}"`);
              const rawText = await readFile(found.filePath, 'utf8');
              const parsed = typeof claw.parseJsonc === 'function' ? claw.parseJsonc(rawText) : JSON.parse(rawText);
              result = {
                id: found.id,
                source: found.source,
                filePath: found.filePath,
                active: found.active,
                raw: parsed,
              };
              break;
            }
            case 'saveModelProfile': {
              const id = sanitizeProfileId(params.id);
              const scope = params.scope === 'project' ? 'project' : 'global';
              const payload = params.profile;
              if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                throw new Error('模型配置内容无效');
              }
              const baseDir =
                scope === 'project'
                  ? (typeof claw.getProjectClawDir === 'function'
                      ? claw.getProjectClawDir(bridge.workspace)
                      : join(bridge.workspace, '.clawminions'))
                  : (typeof claw.getGlobalClawDir === 'function'
                      ? claw.getGlobalClawDir()
                      : resolve('.clawminions'));
              const modelsDir = join(baseDir, 'models');
              const targetFile = join(modelsDir, `${id}.json`);
              // Validate strictly via ClawMinions' own schema parser before writing to disk
              if (typeof claw.parseModelProfileObject === 'function') {
                claw.parseModelProfileObject(id, payload, targetFile, scope);
              }
              await mkdir(modelsDir, { recursive: true });
              // If editing an existing .jsonc file under the same scope/id, remove old .jsonc to avoid duplicates
              const oldJsonc = join(modelsDir, `${id}.jsonc`);
              if (existsSync(oldJsonc) && targetFile !== oldJsonc) {
                await unlink(oldJsonc).catch(() => {});
              }
              // If user renamed an existing profile in place, remove previous file when explicitly provided
              if (typeof params.previousId === 'string' && params.previousId.trim() && params.previousId.trim() !== id) {
                const prevScope = params.previousScope === 'project' ? 'project' : 'global';
                const prevBase =
                  prevScope === 'project'
                    ? (typeof claw.getProjectClawDir === 'function'
                        ? claw.getProjectClawDir(bridge.workspace)
                        : join(bridge.workspace, '.clawminions'))
                    : (typeof claw.getGlobalClawDir === 'function'
                        ? claw.getGlobalClawDir()
                        : resolve('.clawminions'));
                for (const ext of ['.json', '.jsonc']) {
                  const prevPath = join(prevBase, 'models', `${params.previousId.trim()}${ext}`);
                  if (existsSync(prevPath)) await unlink(prevPath).catch(() => {});
                }
              }
              await writeFile(targetFile, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
              if (bridge.reloadResources) {
                await bridge.reloadResources();
              }
              if (params.activate && bridge.switchModelProfile) {
                await bridge.switchModelProfile(id);
              }
              const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const nextLimits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined;
              const nextResources = bridge.getResourceStatus ? bridge.getResourceStatus() : undefined;
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: nextProfiles,
                limits: nextLimits,
                resources: nextResources,
              });
              result = { id, filePath: targetFile, profiles: nextProfiles };
              break;
            }
            case 'deleteModelProfile': {
              const id = String(params.id ?? '').trim();
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const found = profiles.find((p) => p.id === id);
              if (!found) throw new Error(`未找到配置 "${id}"`);
              if (found.source === 'config') {
                throw new Error('无法删除通过 --config 指定的单文件配置');
              }
              await unlink(found.filePath);
              if (bridge.reloadResources) {
                await bridge.reloadResources();
              }
              const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const nextLimits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined;
              const nextResources = bridge.getResourceStatus ? bridge.getResourceStatus() : undefined;
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: nextProfiles,
                limits: nextLimits,
                resources: nextResources,
              });
              result = { ok: true, profiles: nextProfiles };
              break;
            }
            case 'fetchRemoteModels': {
              result = await fetchRemoteModels(params, claw.redactSecrets);
              break;
            }
            case 'switchModelProfile': {
              if (!bridge.switchModelProfile) throw new Error('switchModelProfile unavailable');
              const profile = await bridge.switchModelProfile(String(params.profileId ?? ''));
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
              });
              result = profile;
              break;
            }
            case 'getCompactConfig':
              result = await bridge.getCompactConfig();
              break;
            case 'updateCompactConfig':
              result = await bridge.updateCompactConfig(params.scope, params.value);
              break;
            case 'getLimitsConfig':
              result = bridge.getLimitsConfig ? bridge.getLimitsConfig() : {};
              break;
            case 'updateLimitsConfig': {
              if (!bridge.updateLimitsConfig) throw new Error('updateLimitsConfig unavailable');
              result = await bridge.updateLimitsConfig(params.patch ?? {}, { persist: Boolean(params.persist) });
              break;
            }
            case 'getResourceStatus':
              result = bridge.getResourceStatus ? bridge.getResourceStatus() : null;
              break;
            case 'toggleResource': {
              if (!bridge.toggleResource) throw new Error('toggleResource unavailable');
              const enabled = await bridge.toggleResource(
                params.kind,
                String(params.id ?? ''),
                typeof params.enabled === 'boolean' ? params.enabled : undefined,
              );
              result = {
                enabled,
                resources: bridge.getResourceStatus ? bridge.getResourceStatus() : null,
              };
              break;
            }
            case 'reloadResources': {
              if (!bridge.reloadResources) throw new Error('reloadResources unavailable');
              const resources = await bridge.reloadResources();
              emitFrame({
                type: 'models_updated',
                models: bridge.models,
                profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
                resources,
                pluginCommands: bridge.listPluginCommands
                  ? bridge.listPluginCommands().map((c) => ({
                      name: c.name,
                      ...(c.aliases?.length ? { aliases: [...c.aliases] } : {}),
                      description: c.description,
                      ...(c.argHint ? { argHint: c.argHint } : {}),
                    }))
                  : [],
              });
              result = resources;
              break;
            }
            case 'expandSkillCommand':
              if (!bridge.expandSkillCommand) throw new Error('expandSkillCommand unavailable');
              result = await bridge.expandSkillCommand(
                String(params.skillName ?? ''),
                params.taskText ? String(params.taskText) : undefined,
              );
              break;
            case 'runPluginCommand': {
              if (!bridge.runPluginCommand) throw new Error('runPluginCommand unavailable');
              const notifications = [];
              const output = await bridge.runPluginCommand(
                String(params.name ?? ''),
                String(params.args ?? ''),
                (msg) => notifications.push(String(msg)),
              );
              result = {
                output: typeof output === 'string' ? output : '',
                notifications,
                limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
              };
              break;
            }
            case 'exportTraceReport':
              if (!bridge.exportTraceReport) throw new Error('exportTraceReport unavailable');
              result = {
                path: await bridge.exportTraceReport(params.outputPath ? String(params.outputPath) : undefined),
              };
              break;
            case 'getFileDiff':
              result = await getFileDiff(bridge.workspace, String(params.path ?? ''));
              break;
            case 'readWorkspaceFile':
              result = await readWorkspaceFile(bridge.workspace, String(params.path ?? ''));
              break;
            case 'listGitChangedFiles':
              result = await listGitChangedFiles(bridge.workspace);
              break;
            case 'checkForUpdates': {
              const currentVersion = typeof params.currentVersion === 'string' && params.currentVersion.trim()
                ? params.currentVersion.trim() : (bridge.appVersion ?? claw.APP_VERSION ?? '0.2.0');
              if (typeof claw.checkForUpdates === 'function') result = await claw.checkForUpdates({ currentVersion });
              else if (bridge.checkForUpdates) result = await bridge.checkForUpdates();
              else result = { status: 'error', currentVersion, updateAvailable: false, releaseUrl: claw.GITHUB_RELEASES_URL ?? 'https://github.com/Dipsy233/ClawMinions/releases', assets: [], checkedAt: new Date().toISOString(), error: 'checkForUpdates unavailable in current bridge bundle' };
              break;
            }
            case 'shutdown':
              if (id !== undefined) emitFrame({ type: 'response', id, ok: true, result: { ok: true } });
              finish();
              return;
            default:
              throw new Error(`Unknown bridge RPC method: ${method}`);
          }
          if (['switchSessionToRun', 'startGoal', 'startNewSession', 'deleteRun'].includes(method) && lanReady) {
            await refreshLanRecentRuns(true);
          }
          if (remote) return result;
          if (id !== undefined) {
            emitFrame({ type: 'response', id, ok: true, result });
          }
        } catch (err) {
          if (remote) throw new Error('Remote operation failed; inspect desktop for details');
          const message = err instanceof Error ? err.message : String(err);
          if (id !== undefined) {
            emitFrame({ type: 'response', id, ok: false, error: message });
          } else {
            emitFrame({ type: 'bridge_error', error: message });
          }
        }
      };

      let rpcQueue = Promise.resolve();
      const serializeRpc = task => {
        const result = rpcQueue.then(task);
        rpcQueue = result.then(() => {}, () => {});
        return result;
      };
      const lanStatus = () => {
        const status = lan.status();
        return { ...status, addresses: status.enabled ? Object.values(networkInterfaces()).flat().filter(n => n && n.family === 'IPv4' && !n.internal).map(n => `http://${n.address}:${status.port}`) : [] };
      };
      lan = createLanServer({
        workspace: () => bridge.workspace,
        getSessionId: sessionId,
        getSnapshot: () => [lanReady && { ...lanReady, payload: { ...lanReady.payload, runDir: bridge.runDir } }, ...lanEvents, lanSession].filter(Boolean),
        getRunsMeta: () => buildLanRunsMeta(),
        getRunSnapshot: (targetRunId) => buildLanRunSnapshot(targetRunId),
        dispatch: (method, params, context) => serializeRpc(async () => {
          const allowed = new Set([
            'ping',
            'listRecentRuns',
            'getRunSnapshot',
            'switchSessionToRun',
            'deleteRun',
            'replyQuestion',
            'continueRun',
            'sendFromUser',
            'stop',
            'startNewSession',
            'startGoal',
            'listGitChangedFiles',
            'getFileDiff',
            'readWorkspaceFile',
            'listModelProfiles',
            'getModelProfileRaw',
            'switchModelProfile',
            'saveModelProfile',
            'deleteModelProfile',
            'fetchRemoteModels',
            'getLimitsConfig',
            'updateLimitsConfig',
            'getCompactConfig',
            'updateCompactConfig',
            'getResourceStatus',
            'toggleResource',
            'reloadResources',
            'checkForUpdates',
          ]);
          if (!allowed.has(method)) { const error = new Error('Method is not available on mobile'); error.status = 403; error.code = 'METHOD_DENIED'; throw error; }
          const casMethods = ['switchSessionToRun','replyQuestion','continueRun','sendFromUser','stop','startNewSession','startGoal'];
          const hasStatelessRunId = typeof params.runId === 'string' && params.runId.trim().length > 0;
          const statelessWrite = (hasStatelessRunId && context.expectedRunId === undefined)
            || (method === 'startGoal' && context.expectedRunId === undefined);
          if (((casMethods.includes(method) && !statelessWrite) || context.expectedRunId !== undefined) && context.expectedRunId !== sessionId()) {
            throw Object.assign(new Error('Session changed; refresh before retrying'), { code: 'SESSION_CHANGED', status: 409 });
          }
          if (Object.keys(params).some(key => ['workspace','workspaces','runDir','outputPath','directory'].includes(key))) throw new Error('Workspace overrides are forbidden');
          if (method === 'startGoal' || method === 'startNewSession') {
            if (Object.keys(params).some(key => key !== 'goal' && key !== 'detached') || (params.goal !== undefined && (typeof params.goal !== 'string' || params.goal.length > 20000)) || (method === 'startGoal' && !params.goal?.trim())) throw new Error('Invalid session request');
          }
          if (method === 'getRunSnapshot') {
            return await buildLanRunSnapshot(String(params.runId ?? '').trim());
          }
          if (method === 'switchSessionToRun') {
            const runs = bridge.listRecentRuns ? await bridge.listRecentRuns() : [];
            if (!runs.some(run => run.runId === params.runIdOrDir)) throw new Error('Unknown session in this workspace');
          }
          if (method === 'deleteRun') {
            const runId = String(params.runId ?? '').trim();
            if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) throw new Error('Invalid run id');
            const res = await handleRpc({ method: 'deleteRun', params: { runId } }, true);
            return { ok: Boolean(res?.ok), wasActive: Boolean(res?.wasActive) };
          }
          if (method === 'readWorkspaceFile' || method === 'getFileDiff') {
            const path = await assertArtifact(String(params.path ?? ''));
            if (method === 'readWorkspaceFile') {
              const file = await readWorkspaceFile(bridge.workspace, path);
              file.content = redact(file.content);
              return file;
            }
            const diffResult = await getFileDiff(bridge.workspace, path);
            const safeLines = Array.isArray(diffResult.lines)
              ? diffResult.lines.map(line => (typeof line === 'string' && line.startsWith('-') && !line.startsWith('---')
                ? redact(line)
                : redact(String(line ?? ''))))
              : [];
            return {
              ...diffResult,
              lines: safeLines,
              diff: safeLines.join('\n'),
            };
          }
          if (method === 'listRecentRuns') {
            return await refreshLanRecentRuns(false);
          }
          if (method === 'listGitChangedFiles') {
            const files = await listGitChangedFiles(bridge.workspace);
            const approved = [];
            for (const file of files) { try { await assertArtifact(file.path); approved.push(file); } catch {} }
            return approved;
          }
          if (method === 'listModelProfiles') {
            const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
            return projectLanProfiles(profiles);
          }
          if (method === 'getModelProfileRaw') {
            const rawPayload = await handleRpc({ method: 'getModelProfileRaw', params: { id: String(params.id ?? '') } }, true);
            return projectLanRawProfilePayload(rawPayload);
          }
          if (method === 'switchModelProfile') {
            const switched = await handleRpc({ method: 'switchModelProfile', params: { profileId: String(params.profileId ?? '') } }, true);
            return projectLanProfiles(switched ? [switched] : [])[0] ?? { ok: true };
          }
          if (method === 'saveModelProfile') {
            const nextProfile = params.profile && typeof params.profile === 'object' && !Array.isArray(params.profile)
              ? structuredClone(params.profile)
              : null;
            if (!nextProfile) throw new Error('Invalid model profile payload');
            if (params.keepExistingApiKey === true) {
              const lookupId = String(params.previousId ?? params.id ?? '').trim();
              if (lookupId) {
                const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
                const existing = profiles.find(p => p.id === lookupId);
                if (existing?.filePath && existsSync(existing.filePath)) {
                  const oldRawText = await readFile(existing.filePath, 'utf8');
                  const oldDoc = typeof claw.parseJsonc === 'function' ? claw.parseJsonc(oldRawText) : JSON.parse(oldRawText);
                  if (oldDoc && typeof oldDoc === 'object') {
                    if (!nextProfile.apiKey && !nextProfile.apiKeyEnv && typeof oldDoc.apiKey === 'string' && oldDoc.apiKey.trim()) {
                      nextProfile.apiKey = oldDoc.apiKey;
                    }
                    if (nextProfile.models && typeof nextProfile.models === 'object' && oldDoc.models && typeof oldDoc.models === 'object') {
                      for (const [alias, entry] of Object.entries(nextProfile.models)) {
                        const prevEntry = oldDoc.models[alias];
                        if (entry && typeof entry === 'object' && !entry.apiKey && !entry.apiKeyEnv && prevEntry && typeof prevEntry.apiKey === 'string' && prevEntry.apiKey.trim()) {
                          entry.apiKey = prevEntry.apiKey;
                        }
                      }
                    }
                  }
                }
              }
            }
            const saved = await handleRpc({
              method: 'saveModelProfile',
              params: {
                id: params.id,
                scope: params.scope,
                profile: nextProfile,
                activate: Boolean(params.activate),
                ...(typeof params.previousId === 'string' ? { previousId: params.previousId } : {}),
                ...(typeof params.previousScope === 'string' ? { previousScope: params.previousScope } : {}),
              },
            }, true);
            return {
              id: saved?.id,
              profiles: projectLanProfiles(saved?.profiles ?? []),
            };
          }
          if (method === 'deleteModelProfile') {
            const deleted = await handleRpc({ method: 'deleteModelProfile', params: { id: String(params.id ?? '') } }, true);
            return { ok: Boolean(deleted?.ok), profiles: projectLanProfiles(deleted?.profiles ?? []) };
          }
          if (method === 'fetchRemoteModels') {
            const fetchParams = {
              protocol: params.protocol,
              baseUrl: params.baseUrl,
              ...(typeof params.apiKey === 'string' && params.apiKey.trim() ? { apiKey: params.apiKey.trim() } : {}),
              ...(typeof params.apiKeyEnv === 'string' && params.apiKeyEnv.trim() ? { apiKeyEnv: params.apiKeyEnv.trim() } : {}),
            };
            if (!fetchParams.apiKey && !fetchParams.apiKeyEnv && typeof params.profileId === 'string' && params.profileId.trim()) {
              const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
              const existing = profiles.find(p => p.id === params.profileId.trim());
              if (existing?.filePath && existsSync(existing.filePath)) {
                try {
                  const oldRawText = await readFile(existing.filePath, 'utf8');
                  const oldDoc = typeof claw.parseJsonc === 'function' ? claw.parseJsonc(oldRawText) : JSON.parse(oldRawText);
                  if (typeof oldDoc?.apiKey === 'string' && oldDoc.apiKey.trim()) {
                    fetchParams.apiKey = oldDoc.apiKey.trim();
                  } else if (typeof oldDoc?.apiKeyEnv === 'string' && oldDoc.apiKeyEnv.trim()) {
                    fetchParams.apiKeyEnv = oldDoc.apiKeyEnv.trim();
                  }
                } catch { /* ignore unreadable profile */ }
              }
            }
            const fetched = await handleRpc({ method: 'fetchRemoteModels', params: fetchParams }, true);
            return {
              models: Array.isArray(fetched?.models) ? fetched.models : [],
              endpointUsed: typeof fetched?.endpointUsed === 'string' ? redact(fetched.endpointUsed) : '',
            };
          }
          if (method === 'getLimitsConfig') {
            return await handleRpc({ method: 'getLimitsConfig', params: {} }, true);
          }
          if (method === 'updateLimitsConfig') {
            const updated = await handleRpc({
              method: 'updateLimitsConfig',
              params: { patch: params.patch ?? {}, persist: Boolean(params.persist) },
            }, true);
            if (lanReady && updated && typeof updated === 'object') {
              lanReady.payload.limits = updated;
              lan?.publish({ type: 'models_updated', models: lanReady.payload.models, limits: updated });
            }
            return updated;
          }
          if (method === 'getCompactConfig') {
            const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
            return projectLanCompactSettings(cfg);
          }
          if (method === 'updateCompactConfig') {
            await handleRpc({ method: 'updateCompactConfig', params: { scope: params.scope, value: params.value } }, true);
            const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
            return projectLanCompactSettings(cfg);
          }
          if (method === 'getResourceStatus') {
            const res = await handleRpc({ method: 'getResourceStatus', params: {} }, true);
            return projectLanResources(res);
          }
          if (method === 'toggleResource') {
            const toggled = await handleRpc({
              method: 'toggleResource',
              params: {
                kind: params.kind,
                id: String(params.id ?? ''),
                ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
              },
            }, true);
            const safeResources = projectLanResources(toggled?.resources);
            if (lanReady && safeResources) {
              lanReady.payload.resources = safeResources;
              lan?.publish({ type: 'models_updated', models: lanReady.payload.models, resources: safeResources });
            }
            return { enabled: Boolean(toggled?.enabled), resources: safeResources };
          }
          if (method === 'reloadResources') {
            const res = await handleRpc({ method: 'reloadResources', params: {} }, true);
            return projectLanResources(res);
          }
          if (method === 'checkForUpdates') {
            const res = await handleRpc({
              method: 'checkForUpdates',
              params: typeof params.currentVersion === 'string' ? { currentVersion: params.currentVersion } : {},
            }, true);
            return res;
          }
          const result = await handleRpc({ method, params }, true);
          if (method === 'startGoal') return { ok: true, ...(typeof result?.runId === 'string' && result.runId ? { runId: result.runId } : {}) };
          if (method === 'startNewSession') return { ok: true };
          return redact(result);
        }),
      });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch (err) {
          emitFrame({ type: 'bridge_error', error: `Invalid JSON request: ${err instanceof Error ? err.message : String(err)}` });
          return;
        }
        void serializeRpc(() => handleRpc(parsed));
      });
    });
  };

  await claw.main(['--workspace', workspace], {
    tui: desktopTuiHost,
    isTTY: true,
  });
}

boot().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  emitFrame({ type: 'bridge_error', error: message, fatal: true });
  process.stderr.write(`ClawMinions Desktop Bridge fatal error: ${message}\n`);
  process.exitCode = 1;
});
