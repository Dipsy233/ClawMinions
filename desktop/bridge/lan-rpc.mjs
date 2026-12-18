/**
 * Desktop NDJSON Bridge — LAN (mobile) security boundary & RPC dispatcher.
 *
 * Enforces method allowlist, workspace override denial, per-run artifact
 * allowlist checks, secret redaction, and safe response projection on top of
 * the core desktop RPC handler.
 */
import { existsSync } from 'node:fs';
import {
  getFileDiff,
  readWorkspaceFile,
  listGitChangedFiles,
} from './workspace-files.mjs';

const LAN_ALLOWED_METHODS = new Set([
  'listRecentRuns',
  'getRunSnapshot',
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

export function createLanRpcDispatcher({
  bridge,
  claw,
  artifacts,
  projector,
  handleRpc,
  getLan,
  getLanReady,
  refreshLanRecentRuns,
  buildLanRunSnapshot,
  readProfileDoc,
}) {
  return async function dispatchLanRpc(method, params = {}) {
    if (!LAN_ALLOWED_METHODS.has(method)) {
      const error = new Error(`Method not allowed over LAN: ${method}`);
      error.status = 403;
      throw error;
    }
    if (Object.keys(params).some((key) => FORBIDDEN_WORKSPACE_KEYS.has(key))) {
      throw new Error('Workspace overrides are forbidden');
    }
    if (method === 'startGoal' || method === 'startNewSession') {
      if (Object.keys(params).some((key) => key !== 'goal' && key !== 'detached')) {
        throw new Error('Unsupported session parameters');
      }
    }
    if (method === 'listRecentRuns') {
      return projector.projectLanRecentRuns(await refreshLanRecentRuns(false));
    }
    if (method === 'getRunSnapshot') {
      return await buildLanRunSnapshot(String(params.runId ?? params.runIdOrDir ?? ''));
    }
    if (method === 'switchSessionToRun') {
      const runId = String(params.runIdOrDir ?? '').trim();
      const runs = await refreshLanRecentRuns(false);
      if (!runId || !runs.some((r) => r.runId === runId)) throw new Error('Unknown session in this workspace');
      return await handleRpc({ method, params: { runIdOrDir: runId } }, true);
    }
    if (method === 'deleteRun') {
      const runId = String(params.runId ?? '').trim();
      if (!runId || !/^[a-zA-Z0-9._-]+$/.test(runId)) throw new Error('Invalid run id');
      const res = await handleRpc({ method: 'deleteRun', params: { runId } }, true);
      return { ok: Boolean(res?.ok), wasActive: Boolean(res?.wasActive) };
    }
    if (method === 'readWorkspaceFile' || method === 'getFileDiff') {
      const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
      const path = await artifacts.assertAllowed(bridge.workspace, String(params.path ?? ''), targetRunId);
      if (method === 'readWorkspaceFile') {
        const file = await readWorkspaceFile(bridge.workspace, path);
        file.content = projector.redact(file.content);
        return file;
      }
      const diffResult = await getFileDiff(bridge.workspace, path);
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
      const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
      const files = await listGitChangedFiles(bridge.workspace);
      const approved = [];
      for (const file of files) {
        try {
          await artifacts.assertAllowed(bridge.workspace, file.path, targetRunId);
          approved.push(file);
        } catch { /* skip non-artifact files */ }
      }
      return approved;
    }
    if (method === 'listModelProfiles') {
      const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
      return projector.projectLanProfiles(profiles);
    }
    if (method === 'getModelProfileRaw') {
      const rawPayload = await handleRpc({ method: 'getModelProfileRaw', params: { id: String(params.id ?? '') } }, true);
      return projector.projectLanRawProfilePayload(rawPayload);
    }
    if (method === 'switchModelProfile') {
      const switched = await handleRpc({
        method: 'switchModelProfile',
        params: {
          profileId: String(params.profileId ?? ''),
          ...(typeof params.syncAllModels === 'boolean' ? { syncAllModels: params.syncAllModels } : {}),
        },
      }, true);
      return projector.projectLanProfiles(switched ? [switched] : [])[0] ?? { ok: true };
    }
    if (method === 'saveModelProfile') {
      const nextProfile = params.profile && typeof params.profile === 'object' && !Array.isArray(params.profile)
        ? structuredClone(params.profile)
        : null;
      if (!nextProfile) throw new Error('Invalid model profile payload');
      if (params.keepExistingApiKey === true && typeof claw.saveModelProfileFile !== 'function') {
        const lookupId = String(params.previousId ?? params.id ?? '').trim();
        if (lookupId) {
          const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          const existing = profiles.find((p) => p.id === lookupId);
          if (existing?.filePath && existsSync(existing.filePath)) {
            const oldDoc = await readProfileDoc(existing.filePath);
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
          keepExistingApiKey: params.keepExistingApiKey === true,
          activate: Boolean(params.activate),
          ...(typeof params.previousId === 'string' ? { previousId: params.previousId } : {}),
          ...(typeof params.previousScope === 'string' ? { previousScope: params.previousScope } : {}),
        },
      }, true);
      return {
        id: saved?.id,
        profiles: projector.projectLanProfiles(saved?.profiles ?? []),
      };
    }
    if (method === 'deleteModelProfile') {
      const deleted = await handleRpc({ method: 'deleteModelProfile', params: { id: String(params.id ?? '') } }, true);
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
        const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
        const existing = profiles.find((p) => p.id === params.profileId.trim());
        if (existing?.filePath && existsSync(existing.filePath)) {
          try {
            const oldDoc = await readProfileDoc(existing.filePath);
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
        endpointUsed: typeof fetched?.endpointUsed === 'string' ? projector.redact(fetched.endpointUsed) : '',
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
      const lanReady = getLanReady();
      if (lanReady && updated && typeof updated === 'object') {
        lanReady.payload.limits = updated;
        getLan()?.publish({ type: 'models_updated', models: lanReady.payload.models, limits: updated });
      }
      return updated;
    }
    if (method === 'getCompactConfig') {
      const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
      return projector.projectLanCompactSettings(cfg);
    }
    if (method === 'updateCompactConfig') {
      await handleRpc({ method: 'updateCompactConfig', params: { scope: params.scope, value: params.value } }, true);
      const cfg = await handleRpc({ method: 'getCompactConfig', params: {} }, true);
      return projector.projectLanCompactSettings(cfg);
    }
    if (method === 'getResourceStatus') {
      const res = await handleRpc({ method: 'getResourceStatus', params: {} }, true);
      return projector.projectLanResources(res);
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
      return {
        id: toggled?.id,
        kind: toggled?.kind,
        enabled: Boolean(toggled?.enabled),
        resources: projector.projectLanResources(toggled?.resources),
      };
    }
    if (method === 'reloadResources') {
      const res = await handleRpc({ method: 'reloadResources', params: {} }, true);
      return projector.projectLanResources(res);
    }
    if (method === 'checkForUpdates') {
      return await handleRpc({
        method: 'checkForUpdates',
        params: typeof params.currentVersion === 'string' && params.currentVersion.trim()
          ? { currentVersion: params.currentVersion.trim() }
          : {},
      }, true);
    }
    return await handleRpc({ method, params }, true);
  };
}
