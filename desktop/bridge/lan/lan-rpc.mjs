/**
 * Desktop NDJSON Bridge — LAN (mobile) security boundary & RPC dispatcher.
 *
 * Enforces method allowlist, workspace path override denial, server-side
 * workspaceKey / sessionKey validation, per-session artifact allowlist checks,
 * secret redaction, and safe response projection on top of the core Host RPC handler.
 */
import { sanitizeAttachmentRefs } from '../media/attachments.mjs';
import { readRunHistory } from '../files/run-history.mjs';
import {
  getFileDiff,
  readWorkspaceFile,
  listGitChangedFiles,
} from '../files/workspace-files.mjs';

const LAN_ALLOWED_METHODS = new Set([
  'listRecentRuns',
  'getRunSnapshot',
  'getRunHistory',
  'switchSessionToRun',
  'deleteRun',
  'replyQuestion',
  'continueRun',
  'sendFromUser',
  'stop',
  'stopMinion',
  'retryMinion',
  'compactMinion',
  'startNewSession',
  'startGoal',
  'readWorkspaceFile',
  'getFileDiff',
  'listGitChangedFiles',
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

const FORBIDDEN_WORKSPACE_KEYS = new Set(['workspace', 'workspaces', 'runDir', 'outputPath', 'directory']);
const RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function mergeLanSavedProfileWithExisting(nextProfile, oldDoc, options = {}) {
  if (!nextProfile || typeof nextProfile !== 'object' || Array.isArray(nextProfile)) return nextProfile;
  if (!oldDoc || typeof oldDoc !== 'object' || Array.isArray(oldDoc)) return nextProfile;
  const keepKey = options.keepExistingApiKey === true;

  for (const key of Object.keys(oldDoc)) {
    if (['name', 'protocol', 'baseUrl', 'apiKey', 'apiKeyEnv', 'defaultModel', 'models'].includes(key)) continue;
    if (nextProfile[key] === undefined && oldDoc[key] !== undefined) {
      nextProfile[key] = structuredClone(oldDoc[key]);
    }
  }
  if (nextProfile.apiKey === undefined && !nextProfile.apiKeyEnv && typeof oldDoc.apiKey === 'string' && (keepKey || oldDoc.apiKey === '')) {
    nextProfile.apiKey = oldDoc.apiKey;
  }

  if (nextProfile.models && typeof nextProfile.models === 'object' && !Array.isArray(nextProfile.models)
    && oldDoc.models && typeof oldDoc.models === 'object' && !Array.isArray(oldDoc.models)) {
    for (const [alias, entry] of Object.entries(nextProfile.models)) {
      const prevEntry = oldDoc.models[alias];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (!prevEntry || typeof prevEntry !== 'object' || Array.isArray(prevEntry)) continue;
      for (const key of Object.keys(prevEntry)) {
        // Mobile edits model and limits directly; clearing an override restores inheritance.
        if (['model', 'contextWindowTokens', 'maxTokens', 'apiKey', 'hasApiKey'].includes(key)) continue;
        if (key === 'apiKeyEnv' && (entry.apiKey || entry.apiKeyEnv)) continue;
        if (entry[key] === undefined && prevEntry[key] !== undefined) {
          entry[key] = structuredClone(prevEntry[key]);
        }
      }
      if (entry.apiKey === undefined && !entry.apiKeyEnv && typeof prevEntry.apiKey === 'string') {
        // Even an empty key is an explicit override, not a request to inherit.
        if (prevEntry.apiKey === '' || keepKey || (!nextProfile.apiKey && !nextProfile.apiKeyEnv)) {
          entry.apiKey = prevEntry.apiKey;
        }
      }
    }
  }
  return nextProfile;
}

export function createLanRpcDispatcher({
  bridge,
  artifacts,
  projector,
  handleRpc,
  refreshLanRecentRuns,
  buildLanRunSnapshot,
}) {
  const resolveLanTarget = (params = {}) => {
    const rawSessionKey = typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : undefined;
    const rawWorkspaceKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined;
    const rawRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
    if (typeof bridge.resolveEntry === 'function') {
      return bridge.resolveEntry({
        sessionKey: rawSessionKey,
        workspaceKey: rawWorkspaceKey,
        runId: rawRunId,
        allowUnregisteredPath: false,
      });
    }
    return {
      entry: { workspace: bridge.workspace, workspaceKey: bridge.workspaceKey },
      workspaceKey: bridge.workspaceKey,
      runId: rawRunId,
      sessionKey: rawSessionKey,
    };
  };

  return async function dispatchLanRpc(method, params = {}) {
    if (!LAN_ALLOWED_METHODS.has(method)) {
      const error = new Error(`Method not allowed over LAN: ${method}`);
      error.status = 403;
      throw error;
    }
    if (Object.keys(params).some((key) => FORBIDDEN_WORKSPACE_KEYS.has(key))) {
      throw Object.assign(new Error('Workspace overrides are forbidden'), { code: 'FORBIDDEN_PARAM', status: 400 });
    }
    if (method === 'startGoal' || method === 'startNewSession') {
      if (Object.keys(params).some((key) => key !== 'goal' && key !== 'detached' && key !== 'workspaceKey' && key !== 'attachments')) {
        throw Object.assign(new Error('Unsupported session parameters'), { code: 'INVALID_PARAMS', status: 400 });
      }
      if (params.workspaceKey !== undefined) {
        // Validate workspaceKey exists in registry (throws 404 UNKNOWN_WORKSPACE if unregistered)
        resolveLanTarget({ workspaceKey: params.workspaceKey });
      }
    }
    if (params.attachments !== undefined && ['startGoal', 'startNewSession', 'continueRun', 'sendFromUser', 'replyQuestion'].includes(method)) {
      const refs = sanitizeAttachmentRefs(params.attachments);
      const target = resolveLanTarget(params);
      const scope = target.workspaceKey ?? target.entry.workspace;
      for (const ref of refs ?? []) {
        if (ref.mime === 'text/plain') {
          await artifacts.attachments.read(target.entry.workspace, scope, ref.uri, ref.sha256, projector.redact);
        } else {
          artifacts.attachments.assertAllowed(scope, ref.uri, ref.sha256);
        }
      }
      // Pin the workspace used for permission checks even if the active workspace changes during a read.
      params = { ...params, workspaceKey: target.workspaceKey, attachments: refs };
    }
    if (method === 'listRecentRuns') {
      const wsKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined;
      if (wsKey) {
        resolveLanTarget({ workspaceKey: wsKey });
        const runs = await bridge.listRecentRuns(wsKey);
        return projector.projectLanRecentRuns(runs);
      }
      const { runs } = await refreshLanRecentRuns(false);
      return projector.projectLanRecentRuns(runs);
    }
    if (method === 'getRunHistory') {
      const page = await readRunHistory(resolveLanTarget(params), params);
      const key = page.sessionKey ?? page.runId;
      return { ...page, events: page.events.map(event => projector.safeEvent(event, page.runId, key)) };
    }
    if (method === 'getRunSnapshot') {
      const targetId = String(params.sessionKey ?? params.runId ?? params.runIdOrDir ?? '');
      const wsKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined;
      return await buildLanRunSnapshot(targetId, { workspaceKey: wsKey });
    }
    if (method === 'switchSessionToRun') {
      const target = resolveLanTarget({
        sessionKey: params.sessionKey,
        workspaceKey: params.workspaceKey,
        runId: typeof params.runIdOrDir === 'string' ? params.runIdOrDir : params.runId,
      });
      const runId = target.runId || String(params.runIdOrDir ?? '').trim();
      const runs = await bridge.listRecentRuns(target.workspaceKey).catch(() => []);
      if (!runId || !runs.some((r) => r.runId === runId)) {
        throw Object.assign(new Error('Unknown session in this workspace'), { code: 'RUN_NOT_FOUND', status: 404 });
      }
      return await handleRpc({
        method,
        params: {
          runIdOrDir: runId,
          ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
          ...(target.workspaceKey ? { workspaceKey: target.workspaceKey } : {}),
        },
      }, true);
    }
    if (method === 'deleteRun') {
      const target = resolveLanTarget(params);
      const runId = target.runId;
      if (!runId || !RUN_ID_RE.test(runId) || runId === '.' || runId === '..') {
        throw Object.assign(new Error('Invalid run id'), { code: 'INVALID_RUN', status: 400 });
      }
      const res = await handleRpc({
        method: 'deleteRun',
        params: {
          runId,
          ...(target.sessionKey ? { sessionKey: target.sessionKey } : {}),
          ...(target.workspaceKey ? { workspaceKey: target.workspaceKey } : {}),
        },
      }, true);
      return {
        ok: Boolean(res?.ok),
        wasActive: Boolean(res?.wasActive),
        ...(res?.runId ? { runId: res.runId } : {}),
        ...(res?.workspaceKey ? { workspaceKey: res.workspaceKey } : {}),
        ...(res?.sessionKey ? { sessionKey: res.sessionKey } : {}),
      };
    }
    if (method === 'readWorkspaceFile' || method === 'getFileDiff') {
      const target = resolveLanTarget(params);
      const targetWorkspace = target.entry.workspace;
      const scopeKey = target.sessionKey || target.runId || undefined;
      const path = await artifacts.assertAllowed(targetWorkspace, String(params.path ?? ''), scopeKey);
      if (method === 'readWorkspaceFile') {
        const file = await readWorkspaceFile(targetWorkspace, path);
        file.content = projector.redact(file.content);
        return file;
      }
      const diffResult = await getFileDiff(targetWorkspace, path);
      const safeLines = Array.isArray(diffResult?.lines) ? diffResult.lines.map((line) => projector.redact(String(line))) : [];
      return {
        path: diffResult?.path ?? path,
        op: diffResult?.op ?? 'M',
        isDiff: Boolean(diffResult?.isDiff),
        lines: safeLines,
        truncated: Boolean(diffResult?.truncated),
        additions: Number(diffResult?.additions) || 0,
        deletions: Number(diffResult?.deletions) || 0,
      };
    }
    if (method === 'listGitChangedFiles') {
      const target = resolveLanTarget(params);
      const targetWorkspace = target.entry.workspace;
      const scopeKey = target.sessionKey || target.runId || undefined;
      const files = await listGitChangedFiles(targetWorkspace);
      const approved = [];
      for (const file of files) {
        try {
          await artifacts.assertAllowed(targetWorkspace, file.path, scopeKey);
          approved.push(file);
        } catch { /* skip non-artifact files */ }
      }
      return approved;
    }
    // Pin multi-step reads/writes even for older clients that omit the key.
    // Only forward the fields allowed below; Host callSettings validates the registry entry.
    if (params.workspaceKey !== undefined && (typeof params.workspaceKey !== 'string' || !params.workspaceKey.trim())) {
      throw Object.assign(new Error('Invalid workspaceKey'), { code: 'INVALID_WORKSPACE', status: 400 });
    }
    const workspaceKey = params.workspaceKey ?? bridge.workspaceKey;
    const settingsRpc = (name, fields = {}) => handleRpc({ method: name, params: { ...fields, workspaceKey } }, true);
    if (method === 'listModelProfiles') {
      return projector.projectLanProfiles(await settingsRpc(method));
    }
    if (method === 'getModelProfileRaw') {
      const rawPayload = await settingsRpc(method, { id: String(params.id ?? '') });
      return projector.projectLanRawProfilePayload(rawPayload);
    }
    if (method === 'switchModelProfile') {
      const switched = await settingsRpc(method, {
        profileId: String(params.profileId ?? ''),
        ...(typeof params.syncAllModels === 'boolean' ? { syncAllModels: params.syncAllModels } : {}),
      });
      return projector.projectLanProfiles(switched ? [switched] : [])[0] ?? { ok: true };
    }
    if (method === 'saveModelProfile') {
      const nextProfile = params.profile && typeof params.profile === 'object' && !Array.isArray(params.profile)
        ? structuredClone(params.profile)
        : params.profile;
      const isEditingExisting = Boolean(
        (typeof params.previousId === 'string' && params.previousId.trim())
        || params.keepExistingApiKey === true,
      );
      if (isEditingExisting && nextProfile && typeof nextProfile === 'object' && !Array.isArray(nextProfile)) {
        const lookupId = String(params.previousId ?? params.id ?? '').trim();
        if (lookupId) {
          const { raw } = await settingsRpc('getModelProfileRaw', {
            id: lookupId,
            ...(typeof params.previousScope === 'string' ? { scope: params.previousScope } : {}),
          });
          mergeLanSavedProfileWithExisting(nextProfile, raw, {
            keepExistingApiKey: params.keepExistingApiKey === true,
          });
        }
      }
      const saved = await settingsRpc(method, {
        id: params.id,
        scope: params.scope,
        profile: nextProfile,
        keepExistingApiKey: params.keepExistingApiKey === true,
        activate: Boolean(params.activate),
        ...(typeof params.previousId === 'string' ? { previousId: params.previousId } : {}),
        ...(typeof params.previousScope === 'string' ? { previousScope: params.previousScope } : {}),
      });
      return {
        id: saved?.id,
        profiles: projector.projectLanProfiles(saved?.profiles ?? []),
      };
    }
    if (method === 'deleteModelProfile') {
      const deleted = await settingsRpc(method, { id: String(params.id ?? '') });
      return { ok: Boolean(deleted?.ok), profiles: projector.projectLanProfiles(deleted?.profiles ?? []) };
    }
    if (method === 'fetchRemoteModels') {
      const fetchParams = {
        protocol: params.protocol,
        baseUrl: params.baseUrl,
        ...(typeof params.apiKey === 'string' && params.apiKey.trim() ? { apiKey: params.apiKey.trim() } : {}),
        ...(typeof params.apiKeyEnv === 'string' && params.apiKeyEnv.trim() ? { apiKeyEnv: params.apiKeyEnv.trim() } : {}),
      };
      if (!fetchParams.apiKey && !fetchParams.apiKeyEnv && typeof params.profileId === 'string' && params.profileId.trim()) {
        const { raw } = await settingsRpc('getModelProfileRaw', { id: params.profileId.trim() });
        if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) {
          fetchParams.apiKey = raw.apiKey.trim();
        } else if (typeof raw.apiKeyEnv === 'string' && raw.apiKeyEnv.trim()) {
          fetchParams.apiKeyEnv = raw.apiKeyEnv.trim();
        }
      }
      const fetched = await handleRpc({ method: 'fetchRemoteModels', params: fetchParams }, true);
      return {
        models: Array.isArray(fetched?.models) ? fetched.models : [],
        endpointUsed: typeof fetched?.endpointUsed === 'string' ? projector.redact(fetched.endpointUsed) : '',
      };
    }
    if (method === 'getLimitsConfig') return settingsRpc(method);
    if (method === 'updateLimitsConfig') {
      // Worker already emits a workspace-scoped models_updated for this change.
      return settingsRpc(method, { patch: params.patch ?? {}, persist: Boolean(params.persist) });
    }
    if (method === 'getCompactConfig' || method === 'updateCompactConfig') {
      if (method === 'updateCompactConfig') {
        await settingsRpc(method, { scope: params.scope, value: params.value });
      }
      return projector.projectLanCompactSettings(await settingsRpc('getCompactConfig'));
    }
    if (method === 'getResourceStatus' || method === 'reloadResources') {
      return projector.projectLanResources(await settingsRpc(method));
    }
    if (method === 'toggleResource') {
      const toggled = await settingsRpc(method, {
        kind: params.kind,
        id: String(params.id ?? ''),
        ...(typeof params.enabled === 'boolean' ? { enabled: params.enabled } : {}),
      });
      return {
        id: toggled?.id,
        kind: toggled?.kind,
        enabled: Boolean(toggled?.enabled),
        resources: projector.projectLanResources(toggled?.resources),
      };
    }
    if (method === 'checkForUpdates') {
      return await handleRpc({
        method: 'checkForUpdates',
        params: typeof params.currentVersion === 'string' && params.currentVersion.trim()
          ? { currentVersion: params.currentVersion.trim() }
          : {},
      }, true);
    }
    // Validate sessionKey / workspaceKey before forwarding session write RPCs
    if (params.sessionKey !== undefined || params.workspaceKey !== undefined) {
      resolveLanTarget(params);
    }
    return await handleRpc({ method, params }, true);
  };
}
