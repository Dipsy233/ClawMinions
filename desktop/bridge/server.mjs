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
import { mkdir, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rawStdoutWrite = process.stdout.write.bind(process.stdout);

// Keep stdout strictly reserved for NDJSON protocol frames.
console.log = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);
console.info = (...args) => process.stderr.write(`${args.map(String).join(' ')}\n`);

function emitFrame(frame) {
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
    const unsubEvent = bridge.onEvent((event) => {
      emitFrame({ type: 'event', event });
    });
    const unsubState = bridge.onState((state) => {
      emitFrame({ type: 'state', state: slimStateForUi(state) });
    });
    const unsubActiveRuns = bridge.onActiveRunsChange
      ? bridge.onActiveRunsChange((runningRunIds) => {
          emitFrame({ type: 'background_runs', runningRunIds });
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
        appVersion: bridge.appVersion ?? claw.APP_VERSION ?? '0.2.0',
        repoUrl: claw.GITHUB_REPO_URL ?? 'https://github.com/Dipsy233/ClawMinions',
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
        resolveHost();
      };

      rl.on('close', finish);

      const handleRpc = async (msg) => {
        const { id, method, params = {} } = msg;
        try {
          let result;
          switch (method) {
            case 'ping':
              result = { ok: true };
              break;
            case 'getSnapshot':
              result = await buildSnapshot();
              break;
            case 'startGoal':
              if (!bridge.startGoal) throw new Error('startGoal unavailable');
              await bridge.startGoal(String(params.goal ?? ''));
              result = { ok: true, runDir: bridge.runDir };
              break;
            case 'startNewSession':
              if (!bridge.startNewSession) throw new Error('startNewSession unavailable');
              emitFrame({ type: 'session_reset', runDir: '' });
              await bridge.startNewSession(params.goal ? String(params.goal) : undefined);
              result = { ok: true, runDir: bridge.runDir };
              break;
            case 'replyQuestion':
              await bridge.replyQuestion(String(params.answer ?? ''));
              result = { ok: true };
              break;
            case 'continueRun':
              // The host promise covers the entire turn; acknowledge submission without
              // keeping the composer locked until the model finishes replying.
              void bridge.continueRun(
                String(params.followUp ?? ''),
                {
                  ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
                  ...(params.targetId ? { targetId: String(params.targetId) } : {}),
                },
              ).catch((err) => {
                emitFrame({ type: 'bridge_error', error: err instanceof Error ? err.message : String(err) });
              });
              result = { ok: true };
              break;
            case 'sendFromUser':
              bridge.sendFromUser(
                String(params.content ?? ''),
                params.targetId ? String(params.targetId) : undefined,
              );
              result = { ok: true };
              break;
            case 'stop':
              bridge.stop(params.reason ? String(params.reason) : 'Stopped by user');
              result = { ok: true };
              break;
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
                ? params.currentVersion.trim()
                : (bridge.appVersion ?? claw.APP_VERSION ?? '0.2.0');
              if (typeof claw.checkForUpdates === 'function') {
                result = await claw.checkForUpdates({ currentVersion });
              } else if (bridge.checkForUpdates) {
                result = await bridge.checkForUpdates();
              } else {
                result = {
                  status: 'error',
                  currentVersion,
                  updateAvailable: false,
                  releaseUrl: claw.GITHUB_RELEASES_URL ?? 'https://github.com/Dipsy233/ClawMinions/releases',
                  assets: [],
                  checkedAt: new Date().toISOString(),
                  error: 'checkForUpdates unavailable in current bridge bundle',
                };
              }
              break;
            }
            case 'shutdown':
              if (id !== undefined) emitFrame({ type: 'response', id, ok: true, result: { ok: true } });
              finish();
              return;
            default:
              throw new Error(`Unknown bridge RPC method: ${method}`);
          }
          if (id !== undefined) {
            emitFrame({ type: 'response', id, ok: true, result });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (id !== undefined) {
            emitFrame({ type: 'response', id, ok: false, error: message });
          } else {
            emitFrame({ type: 'bridge_error', error: message });
          }
        }
      };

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
        void handleRpc(parsed);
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
