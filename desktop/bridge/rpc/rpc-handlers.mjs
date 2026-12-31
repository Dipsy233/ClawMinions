/**
 * Desktop NDJSON Bridge — RPC method router.
 *
 * Shared by both the long-lived multi-workspace Host (`server.mjs`) and the
 * single-workspace Worker (`workspace-worker.mjs`). When running in Host mode,
 * session/workspace-scoped RPCs route via `bridge.resolveEntry` / `sessionKey` /
 * `workspaceKey` without disturbing the active PC workspace.
 */
import { createQuestionClaims } from './question-claims.mjs';
import { readMemberProfile } from '../files/member-profile.mjs';
import { readRunHistory } from '../files/run-history.mjs';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  sameWorkspace,
  readWorkspaceRunPage,
  safeResolveRunDir,
  getFileDiff,
  readWorkspaceFile,
  listGitChangedFiles,
} from '../files/workspace-files.mjs';
import {
  computeEventsLastSeq,
  projectLanSessionSnapshot,
  slimStateForUi,
} from '../lan/lan-projector.mjs';
import { sanitizeProfileId, fetchRemoteModels } from './remote-models.mjs';
import {
  prepareAttachmentRefs,
  resolveWorkspaceAttachmentFileInfo,
  sanitizeAttachmentRefs,
  stageWorkspaceAttachmentBytes,
  stageWorkspaceAttachmentPath,
} from '../media/attachments.mjs';
import { stageDroppedFile } from '../media/dropped-files.mjs';

const settingsReads = new Set([
  'getModelSettings', 'listModelProfiles', 'getModelProfileRaw', 'getLimitsConfig', 'getLimitsSettings',
  'getCompactConfig', 'getResourceSettings', 'getResourceStatus', 'getPluginConfig', 'reloadResources',
]);
const settingsWrites = new Set([
  'switchModelProfile', 'saveModelProfile', 'deleteModelProfile', 'updateLimitsConfig',
  'updateCompactConfig', 'toggleResource', 'updatePluginConfig', 'createPluginScaffold',
]);

function messageRecipients({ targetId, targetIds }) {
  const recipient = ref => {
    if (typeof ref !== 'string' || !ref.trim()) throw new Error('Recipient must be a nonempty string');
    return ref.trim();
  };
  if (targetIds === undefined) return targetId === undefined ? {} : { targetId: recipient(targetId) };
  if (targetId !== undefined) throw new Error('targetId and targetIds are mutually exclusive');
  if (!Array.isArray(targetIds) || !targetIds.length) throw new Error('targetIds must be a non-empty array');
  return { targetIds: [...new Set(targetIds.map(recipient))] };
}

export function createBridgeRpcHandler({
  bridge,
  claw,
  artifacts,
  getLan,
  lanStatus,
  sessionId,
  getSubscribedRunId,
  setSubscribedRunId,
  getSubscribedSessionKey,
  setSubscribedSessionKey,
  setLanSession,
  emitFrame,
  rawStdoutWrite,
  emitEventsBatched,
  replayRunEvents,
  refreshLanRecentRuns,
  broadcastRunsUpdated,
  broadcastModelsUpdated,
  buildSnapshot,
  desktopMedia,
  loadRawRunSnapshot,
  redactLanText,
  getProfileDirs,
  readProfileDoc,
  isWorker = false,
}) {
  const isHostMode = !isWorker && typeof bridge.resolveEntry === 'function';
  const claimQuestion = createQuestionClaims(loadRawRunSnapshot);
  // The host only routes metadata. Verify bytes exactly once, in the selected workspace worker.
  const submittedRefs = refs => isHostMode ? sanitizeAttachmentRefs(refs) : prepareAttachmentRefs(bridge.workspace, refs);
  // Protocol fallback for bridges that run without the SDK (see core/types attachmentPlaceholder).
  const attachmentGoal = refs => refs.every(ref => ref.mime.startsWith('image/')) ? '[Attached image]' : '[Attachments]';

  const extractTargetSpec = (params, remote) => ({
    sessionKey: typeof params?.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : undefined,
    workspaceKey: typeof params?.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined,
    runId: typeof params?.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined,
    workspace: !remote && typeof params?.workspace === 'string' && params.workspace.trim() ? params.workspace.trim() : undefined,
    allowUnregisteredPath: !remote,
  });

  const findProfile = async (id, scope) => {
    const profiles = bridge.listModelProfiles?.() ?? [];
    const effective = profiles.find(p => p.id === id);
    if (effective && (!scope || scope === effective.source)) return effective;
    if (scope === 'global' && claw.discoverModelProfiles) {
      const { globalDir } = getProfileDirs();
      const { profiles: global } = await claw.discoverModelProfiles({ globalDir });
      const hidden = global.find(p => p.id === id);
      if (hidden) return { ...hidden, active: false };
    }
    throw new Error(`未找到配置 "${id}"`);
  };

  const emitScopedError = (resolved, err) => {
    emitFrame({
      type: 'bridge_error',
      ...(resolved?.runId ? { runId: resolved.runId } : {}),
      ...(resolved?.workspaceKey ? { workspaceKey: resolved.workspaceKey } : {}),
      ...(resolved?.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
      error: err instanceof Error ? err.message : String(err),
    });
  };

  return async function handleRpc(msg, remote = false) {
    const { id, method, params = {} } = msg;
    const lan = getLan();
    try {
      let result;
      const write = settingsWrites.has(method);
      if (write || settingsReads.has(method)) {
        if (remote && ['getPluginConfig', 'updatePluginConfig', 'createPluginScaffold'].includes(method)) {
          throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
        }
        if (params.scope !== undefined && params.scope !== 'global' && params.scope !== 'project'
          && !(params.scope === 'inherit' && (method === 'toggleResource' || method === 'switchModelProfile'))) {
          throw new Error('Invalid settings scope');
        }
        if (isHostMode) {
          result = await bridge.callSettings(extractTargetSpec(params, remote), method, params, write && (method !== 'updateLimitsConfig' || params.persist === true));
          if (remote) return result;
          emitFrame({ type: 'response', id, ok: true, result });
          return;
        }
      }
      switch (method) {
        case 'getLanStatus':
          result = lanStatus();
          break;
        case 'startLan':
          await refreshLanRecentRuns(false);
          await lan.start({
            endpoints: Array.isArray(params.endpoints) ? params.endpoints : undefined,
          });
          result = lanStatus();
          break;
        case 'stopLan':
          await lan.stop({ revokeClients: false });
          result = lanStatus();
          break;
        case 'rotateLanPairing':
          lan.rotatePairing(typeof params.endpointId === 'string' ? params.endpointId : undefined);
          result = lanStatus();
          break;
        case 'revokeLanClient':
          lan.revoke(String(params.clientId ?? ''));
          result = lanStatus();
          break;
        case 'ping':
          result = { ok: true };
          break;
        case 'registerWorkspaces': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          if (typeof bridge.registerWorkspaces !== 'function') {
            result = { ok: true, workspaces: [] };
            break;
          }
          const reg = bridge.registerWorkspaces(Array.isArray(params.workspaces) ? params.workspaces : []);
          if (reg.addedCount > 0) {
            void refreshLanRecentRuns(true).catch(() => {});
          }
          result = { ok: true, workspaces: reg.workspaces };
          break;
        }
        case 'unregisterWorkspace': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          if (typeof bridge.unregisterWorkspace !== 'function') {
            result = { ok: true, removed: false };
            break;
          }
          const res = await bridge.unregisterWorkspace({
            workspace: typeof params.workspace === 'string' ? params.workspace : undefined,
            workspaceKey: typeof params.workspaceKey === 'string' ? params.workspaceKey : undefined,
          });
          if (res.removed) {
            void refreshLanRecentRuns(true).catch(() => {});
          }
          result = res;
          break;
        }
        case 'selectWorkspace': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          if (typeof bridge.selectWorkspace !== 'function') {
            throw new Error('selectWorkspace unavailable');
          }
          const targetWs = String(params.workspace ?? '').trim();
          const payload = await bridge.selectWorkspace(targetWs);
          if (params.emitReady === true) {
            emitFrame({ type: 'ready', payload });
          }
          void listGitChangedFiles(payload.workspace)
            .then((gitFiles) => {
              emitFrame({
                type: 'git_updated',
                workspaceKey: payload.workspaceKey,
                workspace: payload.workspace,
                gitFiles,
              });
            })
            .catch(() => {});
          void refreshLanRecentRuns(true).catch(() => {});
          result = payload;
          break;
        }
        case 'getSnapshot':
          result = await buildSnapshot();
          break;
        case 'getMemberProfile': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          const { runId, sessionKey, workspaceKey } = extractTargetSpec(params, remote);
          const target = isHostMode ? bridge.resolveEntry({ runId, sessionKey, workspaceKey }) : undefined;
          result = await readMemberProfile(target?.entry.workspace ?? bridge.workspace, target?.runId ?? runId, params.minionId);
          break;
        }
        case 'getRunHistory': {
          // The LAN dispatcher must project these events before returning them.
          if (remote) throw Object.assign(new Error('Unprojected history is local only'), { status: 403 });
          const spec = extractTargetSpec(params, false);
          const target = isHostMode ? bridge.resolveEntry(spec) : { entry: bridge, runId: spec.runId };
          result = await readRunHistory(target, params);
          break;
        }
        case 'getRunSnapshot': {
          const targetId = params.sessionKey ?? params.runId ?? params.runIdOrDir;
          const raw = await loadRawRunSnapshot(targetId, {
            sessionKey: params.sessionKey,
            workspaceKey: params.workspaceKey,
            workspace: !remote ? params.workspace : undefined,
            allowUnregisteredPath: !remote,
          });
          result = {
            runId: raw.runId,
            ...(raw.workspaceKey ? { workspaceKey: raw.workspaceKey } : {}),
            ...(raw.workspaceName ? { workspaceName: raw.workspaceName } : {}),
            ...(raw.sessionKey ? { sessionKey: raw.sessionKey } : {}),
            runDir: raw.runDir,
            ...(raw.state ? { state: slimStateForUi(raw.state) } : {}),
            events: raw.events,
            lastSeq: computeEventsLastSeq(raw.events, raw.lastSeq),
            running: Boolean(raw.running),
          };
          break;
        }
        case 'subscribeRun': {
          const rawSessionKey = typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : null;
          const rawRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : null;
          const rawWsKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : null;

          let nextRunId = rawRunId;
          let nextSessionKey = rawSessionKey;
          let nextWsKey = rawWsKey;

          if (isHostMode) {
            if (rawSessionKey) {
              const resolved = bridge.resolveEntry({ sessionKey: rawSessionKey, workspaceKey: rawWsKey, runId: rawRunId });
              nextRunId = resolved.runId ?? null;
              nextSessionKey = resolved.sessionKey ?? null;
              nextWsKey = resolved.workspaceKey ?? null;
            } else if (rawRunId) {
              const parsed = bridge.parseSessionKey(rawRunId);
              if (parsed) {
                const resolved = bridge.resolveEntry({ sessionKey: rawRunId });
                nextRunId = resolved.runId ?? null;
                nextSessionKey = resolved.sessionKey ?? null;
                nextWsKey = resolved.workspaceKey ?? null;
              } else {
                const resolved = bridge.resolveEntry({ workspaceKey: rawWsKey, runId: rawRunId });
                nextRunId = resolved.runId ?? null;
                nextSessionKey = resolved.sessionKey ?? null;
                nextWsKey = resolved.workspaceKey ?? null;
              }
            } else {
              nextRunId = null;
              nextSessionKey = null;
              nextWsKey = null;
            }
          }

          setSubscribedRunId(nextRunId);
          if (typeof setSubscribedSessionKey === 'function') {
            setSubscribedSessionKey(nextSessionKey);
          }

          let resyncRequired = false;
          const sinceSeq = typeof params.sinceSeq === 'number' && Number.isSafeInteger(params.sinceSeq) && params.sinceSeq >= 0
            ? params.sinceSeq
            : null;
          if (nextRunId && sinceSeq !== null) {
            let delta = null;
            if (isHostMode && typeof bridge.getRunEventsSinceForTarget === 'function') {
              delta = await bridge.getRunEventsSinceForTarget(
                { sessionKey: nextSessionKey, workspaceKey: nextWsKey, runId: nextRunId },
                sinceSeq,
              );
            } else if (typeof bridge.getRunEventsSince === 'function') {
              delta = bridge.getRunEventsSince(nextRunId, sinceSeq);
            }
            if (Array.isArray(delta)) {
              if (delta.length > 0) {
                rawStdoutWrite(`${JSON.stringify({
                  type: 'events_batch',
                  runId: nextRunId,
                  ...(nextWsKey ? { workspaceKey: nextWsKey } : {}),
                  ...(nextSessionKey ? { sessionKey: nextSessionKey } : {}),
                  events: delta,
                  replay: false,
                })}\n`);
              }
            } else {
              try {
                const raw = await loadRawRunSnapshot(nextSessionKey || nextRunId, {
                  sessionKey: nextSessionKey ?? undefined,
                  workspaceKey: nextWsKey ?? undefined,
                });
                const missed = Array.isArray(raw.events)
                  ? raw.events.filter((ev) => typeof ev?.seq === 'number' && ev.seq > sinceSeq)
                  : [];
                if (missed.length > 0) {
                  rawStdoutWrite(`${JSON.stringify({
                    type: 'events_batch',
                    runId: raw.runId,
                    ...(raw.workspaceKey ? { workspaceKey: raw.workspaceKey } : {}),
                    ...(raw.sessionKey ? { sessionKey: raw.sessionKey } : {}),
                    events: missed,
                    replay: false,
                  })}\n`);
                } else if (computeEventsLastSeq(raw.events, raw.lastSeq) > sinceSeq) {
                  resyncRequired = true;
                }
              } catch {
                resyncRequired = true;
              }
            }
          }
          result = {
            ok: true,
            runId: getSubscribedRunId(),
            ...(typeof getSubscribedSessionKey === 'function' ? { sessionKey: getSubscribedSessionKey() } : {}),
            ...(resyncRequired ? { resyncRequired: true } : {}),
          };
          break;
        }
        case 'startGoal': {
          if (!bridge.startGoal) throw new Error('startGoal unavailable');
          const attachments = params.attachments !== undefined ? await submittedRefs(params.attachments) : undefined;
          const rawGoal = typeof params.goal === 'string' ? params.goal.trim() : '';
          if ((!rawGoal && !attachments?.length) || (typeof params.goal === 'string' && params.goal.length > 20000)) {
            throw new Error('Invalid goal');
          }
          const effectiveGoal = rawGoal || attachmentGoal(attachments);
          const detached = remote || params.detached === true;
          if (isHostMode) {
            result = await bridge.startGoal(effectiveGoal, {
              detached,
              remote,
              ...(attachments ? { attachments } : {}),
              workspaceKey: typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined,
              workspace: !remote && typeof params.workspace === 'string' && params.workspace.trim() ? params.workspace.trim() : undefined,
              allowUnregisteredPath: !remote,
            });
          } else {
            const startOpts = (detached || attachments)
              ? { ...(detached ? { detached: true } : {}), ...(attachments ? { attachments } : {}) }
              : undefined;
            const createdRunId = await bridge.startGoal(effectiveGoal, startOpts);
            const resolvedRunId = typeof createdRunId === 'string' && createdRunId ? createdRunId : sessionId();
            result = {
              ok: true,
              ...(resolvedRunId ? { runId: resolvedRunId } : {}),
              ...(bridge.runDir ? { runDir: bridge.runDir } : {}),
            };
          }
          break;
        }
        case 'startNewSession': {
          if (!bridge.startNewSession) throw new Error('startNewSession unavailable');
          const attachments = params.attachments !== undefined ? await submittedRefs(params.attachments) : undefined;
          if (params.goal !== undefined && (typeof params.goal !== 'string' || params.goal.length > 20000)) {
            throw new Error('Invalid goal');
          }
          const trimmedGoal = typeof params.goal === 'string' && params.goal.trim()
            ? params.goal.trim()
            : (attachments?.length ? attachmentGoal(attachments) : undefined);
          if (isHostMode) {
            result = await bridge.startNewSession(trimmedGoal, {
              remote,
              ...(attachments ? { attachments } : {}),
              workspaceKey: typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined,
              workspace: !remote && typeof params.workspace === 'string' && params.workspace.trim() ? params.workspace.trim() : undefined,
              allowUnregisteredPath: !remote,
            });
          } else {
            await bridge.startNewSession(trimmedGoal, attachments ? { attachments } : undefined);
            result = { ok: true, ...(bridge.runDir ? { runDir: bridge.runDir } : {}) };
          }
          break;
        }
        case 'replyQuestion': {
          const target = extractTargetSpec(params, remote);
          const attachments = params.attachments !== undefined ? await submittedRefs(params.attachments) : undefined;
          const answer = String(params.answer ?? '');
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            const release = params.expectedQuestion
              ? await claimQuestion(resolved, params.expectedQuestion, remote ? redactLanText : undefined)
              : undefined;
            try {
              await bridge.replyQuestion(answer, resolved.runId, target, attachments);
            } catch (error) {
              release?.();
              throw error;
            }
            result = {
              ok: true,
              ...(resolved.runId ? { runId: resolved.runId } : {}),
              workspaceKey: resolved.workspaceKey,
              ...(resolved.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
            };
          } else if (typeof bridge.submitAnswer === 'function') {
            const { runId, completion } = await bridge.submitAnswer(answer, target.runId, attachments);
            void completion.catch(err => emitScopedError({ runId }, err));
            result = { ok: true, runId };
          } else {
            // Legacy SDKs expose only the full-turn reply promise.
            void Promise.resolve(bridge.replyQuestion(answer, target.runId, attachments)).catch(err => emitScopedError(target, err));
            result = { ok: true, ...(target.runId ? { runId: target.runId } : {}) };
          }
          break;
        }
        case 'continueRun':
        case 'sendFromUser': {
          const recipients = messageRecipients(params);
          const target = extractTargetSpec(params, remote);
          for (const key of ['sessionKey', 'workspaceKey', 'runId']) {
            if (params[key] !== undefined && !target[key]) throw new Error(`Invalid ${key}`);
          }
          const resolved = isHostMode ? bridge.resolveEntry(target) : target;
          const { runId } = resolved;
          if (runId === 'latest' || (isHostMode && runId && !resolved.sessionKey)) throw new Error('Invalid runId');
          const attachments = params.attachments !== undefined ? await submittedRefs(params.attachments) : undefined;
          if (method === 'sendFromUser') {
            const content = String(params.content ?? '');
            const to = recipients.targetIds ?? recipients.targetId;
            if (isHostMode) await bridge.sendFromUser(content, to, runId, target, attachments);
            else await bridge.sendFromUser(content, to, runId, attachments);
          } else {
            const followUp = String(params.followUp ?? '');
            const overrides = {
              ...recipients,
              ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
              ...(typeof params.maxTurns === 'number' ? { maxTurns: params.maxTurns } : {}),
              ...(typeof params.onlyTarget === 'boolean' ? { onlyTarget: params.onlyTarget } : {}),
              ...(runId ? { runId } : {}),
              ...(remote || params.detached === true || runId ? { detached: true } : {}),
              ...(attachments ? { attachments } : {}),
            };
            if (isHostMode) {
              await bridge.continueRun(followUp, overrides, target);
            } else if (typeof bridge.submitContinuation === 'function') {
              // Reject invalid submissions via RPC; only failures after acceptance are events.
              const { completion } = await bridge.submitContinuation(followUp, overrides);
              void completion?.catch(err => emitScopedError(resolved, err));
            } else {
              // Legacy SDKs ignore targetIds, which would send to the default recipient.
              if (recipients.targetIds) throw new Error('Multi-recipient follow-ups require an updated SDK');
              void bridge.continueRun(followUp, overrides).catch(err => emitScopedError(resolved, err));
            }
          }
          result = {
            ok: true,
            ...(runId ? { runId } : {}),
            ...(isHostMode ? { workspaceKey: resolved.workspaceKey } : {}),
            ...(resolved.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
          };
          break;
        }
        case 'attachment.stageFile': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          const { sessionKey, workspaceKey } = extractTargetSpec(params, remote);
          const ws = isHostMode ? bridge.resolveEntry({ sessionKey, workspaceKey }).entry.workspace : bridge.workspace;
          result = await stageDroppedFile(ws, params.path);
          break;
        }
        case 'attachment.stagePath':
        case 'stageAttachmentPath': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          const filePath = String(params.path ?? '').trim();
          const caption = typeof params.caption === 'string' && params.caption.trim() ? params.caption.trim() : undefined;
          const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined;
          if (!isHostMode && typeof bridge.stageAttachment === 'function') {
            result = await bridge.stageAttachment({ path: filePath, ...(name ? { name } : {}), ...(caption ? { caption } : {}) });
          } else {
            result = await stageWorkspaceAttachmentPath(ws, filePath, { name, caption });
          }
          break;
        }
        case 'attachment.stageBytes':
        case 'stageAttachmentBytes': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          const name = typeof params.name === 'string' && params.name.trim() ? params.name.trim() : undefined;
          const caption = typeof params.caption === 'string' && params.caption.trim() ? params.caption.trim() : undefined;
          let rawBytes;
          if (typeof params.base64 === 'string' && params.base64.trim()) {
            const cleanB64 = params.base64.trim().replace(/^data:[^;]+;base64,/i, '');
            rawBytes = Buffer.from(cleanB64, 'base64');
          } else if (Array.isArray(params.bytes)) {
            rawBytes = Uint8Array.from(params.bytes);
          } else {
            throw new Error('base64 or bytes is required');
          }
          if (!isHostMode && typeof bridge.stageAttachment === 'function') {
            result = await bridge.stageAttachment({ bytes: rawBytes, ...(name ? { name } : {}), ...(caption ? { caption } : {}) });
          } else {
            result = await stageWorkspaceAttachmentBytes(ws, rawBytes, { name, caption });
          }
          break;
        }
        case 'attachment.resolvePath':
        case 'resolveAttachmentPath': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          const idOrUri = String(params.idOrUri ?? params.uri ?? params.id ?? '').trim();
          const info = await resolveWorkspaceAttachmentFileInfo(ws, idOrUri, params.sha256);
          if (!info) throw Object.assign(new Error(`Attachment not found: ${idOrUri}`), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
          result = info;
          break;
        }
        case 'attachment.openMedia': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          if (!desktopMedia) throw new Error('Desktop media is unavailable');
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          result = await desktopMedia.open(ws);
          break;
        }
        case 'attachment.read':
        case 'readAttachment': {
          if (remote) throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          if (!desktopMedia) throw new Error('Desktop media is unavailable');
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          const uri = String(params.idOrUri ?? params.uri ?? params.id ?? '').trim();
          const info = await resolveWorkspaceAttachmentFileInfo(ws, uri, params.sha256);
          if (!info) throw Object.assign(new Error('Attachment unavailable or version changed'), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
          result = { ...await desktopMedia.open(ws), uri, mime: info.mime, sha256: info.sha256 };
          break;
        }
        case 'stop': {
          const target = extractTargetSpec(params, remote);
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            await bridge.stop(params.reason ? String(params.reason) : 'Stopped by user', resolved.runId, target);
            result = {
              ok: true,
              ...(resolved.runId ? { runId: resolved.runId } : {}),
              workspaceKey: resolved.workspaceKey,
              ...(resolved.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
            };
          } else {
            const targetRunId = target.runId;
            bridge.stop(params.reason ? String(params.reason) : 'Stopped by user', targetRunId);
            result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
          }
          break;
        }
        case 'stopMinion': {
          if (!bridge.stopMinion) throw new Error('stopMinion unavailable');
          const target = extractTargetSpec(params, remote);
          const targetId = String(params.targetId ?? '').trim();
          if (!targetId) throw new Error('targetId is required');
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            result = await bridge.stopMinion(
              targetId,
              params.reason ? String(params.reason) : 'Stopped by user',
              resolved.runId,
              target,
            );
          } else {
            result = await bridge.stopMinion(
              targetId,
              params.reason ? String(params.reason) : 'Stopped by user',
              target.runId,
            );
          }
          break;
        }
        case 'retryMinion': {
          if (!bridge.retryMinion) throw new Error('retryMinion unavailable');
          const target = extractTargetSpec(params, remote);
          const targetId = String(params.targetId ?? '').trim();
          if (!targetId) throw new Error('targetId is required');
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            const accepted = await bridge.retryMinion(targetId, resolved.runId, target);
            result = {
              ...accepted,
              workspaceKey: resolved.workspaceKey,
              ...(resolved.sessionKey ? { sessionKey: resolved.sessionKey } : {}),
            };
          } else {
            result = await bridge.retryMinion(targetId, target.runId);
          }
          break;
        }
        case 'compactMinion': {
          if (!bridge.compactMinion) throw new Error('compactMinion unavailable');
          const target = extractTargetSpec(params, remote);
          const targetId = typeof params.targetId === 'string' && params.targetId.trim() ? params.targetId.trim() : undefined;
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            result = await bridge.compactMinion(targetId, {
              ...(resolved.runId ? { runId: resolved.runId } : {}),
              ...(params.resumeAfter === true ? { resumeAfter: true } : {}),
            }, target);
          } else {
            result = await bridge.compactMinion(targetId, {
              ...(target.runId ? { runId: target.runId } : {}),
              ...(params.resumeAfter === true ? { resumeAfter: true } : {}),
            });
          }
          break;
        }
        case 'exportRunArchive': {
          if (remote) throw new Error('exportRunArchive is only available on desktop');
          const target = extractTargetSpec(params, remote);
          const resolved = isHostMode ? bridge.resolveEntry(target) : { runId: target.runId, entry: { workspace: bridge.workspace } };
          const runId = resolved.runId || String(params.runId ?? '').trim();
          if (!runId) throw new Error('runId is required');
          const explicitDir = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : undefined;
          let archive;
          if (isHostMode) {
            archive = await bridge.exportRunArchive(runId, explicitDir, target);
            if (archive?.archive) archive = archive.archive;
          } else if (typeof bridge.exportRunArchive === 'function') {
            archive = await bridge.exportRunArchive(runId, explicitDir);
          } else if (typeof claw.exportRunArchive === 'function') {
            if (typeof bridge.flushSession === 'function') {
              await bridge.flushSession(explicitDir || runId).catch(() => {});
            }
            archive = await claw.exportRunArchive({
              workspace: bridge.workspace,
              runId,
              ...(explicitDir ? { directory: explicitDir } : {}),
              appVersion: bridge.appVersion ?? claw?.APP_VERSION,
            });
          } else {
            throw new Error('exportRunArchive unavailable');
          }
          const suggestedName = `${runId.replace(/[^a-zA-Z0-9._-]+/g, '-')}.clawrun.json`;
          const outputPath = typeof params.outputPath === 'string' && params.outputPath.trim() ? resolve(params.outputPath.trim()) : '';
          if (outputPath) {
            await mkdir(dirname(outputPath), { recursive: true });
            const tmpPath = `${outputPath}.tmp-${process.pid}-${Date.now()}`;
            const jsonText = `${JSON.stringify(archive, null, 2)}\n`;
            await writeFile(tmpPath, jsonText, 'utf8');
            try {
              await rename(tmpPath, outputPath);
            } catch {
              await writeFile(outputPath, jsonText, 'utf8');
              await unlink(tmpPath).catch(() => {});
            }
            result = { ok: true, path: outputPath, runId: archive.runId || runId, suggestedName };
          } else {
            result = { ok: true, archive, runId: archive.runId || runId, suggestedName };
          }
          break;
        }
        case 'importRunArchive': {
          if (remote) throw new Error('importRunArchive is only available on desktop');
          let archivePayload = params.archive;
          const filePath = typeof params.filePath === 'string' && params.filePath.trim() ? resolve(params.filePath.trim()) : '';
          if (filePath) {
            const rawText = await readFile(filePath, 'utf8');
            archivePayload = JSON.parse(rawText);
          }
          if (!archivePayload || typeof archivePayload !== 'object') {
            throw new Error('archive or filePath is required');
          }
          const target = extractTargetSpec(params, remote);
          let summary;
          if (isHostMode) {
            const imported = await bridge.importRunArchive(archivePayload, target);
            summary = imported?.run ?? imported;
          } else if (typeof bridge.importRunArchive === 'function') {
            summary = await bridge.importRunArchive(archivePayload);
          } else if (typeof claw.importRunArchive === 'function') {
            summary = await claw.importRunArchive({ workspace: bridge.workspace, archive: archivePayload });
          } else {
            throw new Error('importRunArchive unavailable');
          }
          await broadcastRunsUpdated();
          result = { ok: true, run: summary };
          break;
        }
        case 'listRecentRuns': {
          // Run the paged index query inside the owning worker, serialized with its index writes.
          if (isWorker && params.limit !== undefined && typeof claw.listRecentRuns === 'function') {
            result = await claw.listRecentRuns(bridge.workspace, params.limit);
            break;
          }
          const wsKey = typeof params.workspaceKey === 'string' && params.workspaceKey.trim() ? params.workspaceKey.trim() : undefined;
          result = bridge.listRecentRuns ? await bridge.listRecentRuns(wsKey) : [];
          break;
        }
        case 'listWorkspacesRuns':
        case 'listWorkspaceRuns': {
          const rawList = Array.isArray(params.workspaces) ? params.workspaces : [];
          if (isHostMode && typeof bridge.listWorkspaceRuns === 'function') {
            const { groups, newlyAdded } = await bridge.listWorkspaceRuns(rawList, params.limits);
            if (newlyAdded > 0) {
              void refreshLanRecentRuns(true).catch(() => {});
            }
            result = groups;
            break;
          }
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
          result = await Promise.all(
            unique.map(async (wsPath) => {
              const page = await readWorkspaceRunPage(wsPath, params.limits, limit => {
                if (typeof claw.listRecentRuns === 'function') return claw.listRecentRuns(wsPath, limit);
                if (wsPath === bridge.workspace && bridge.listRecentRuns) return bridge.listRecentRuns(limit);
                return [];
              });
              return { workspace: wsPath, name: basename(wsPath) || wsPath, ...page };
            }),
          );
          break;
        }
        case 'switchSessionToRun': {
          if (!bridge.switchSessionToRun) throw new Error('switchSessionToRun unavailable');
          const target = extractTargetSpec(params, remote);
          if (isHostMode) {
            const resolved = bridge.resolveEntry(target);
            const runIdOrDir = String(params.runIdOrDir ?? resolved.runId ?? 'latest');
            const sw = await bridge.switchSessionToRun(runIdOrDir, target);
            const focusedRunId = sw?.runId || resolved.runId || sessionId();
            const focusedSk = sw?.sessionKey || (focusedRunId ? bridge.sessionKeyFor(resolved.workspaceKey, focusedRunId) : undefined);
            if (resolved.workspaceKey === bridge.workspaceKey) {
              setLanSession(projectLanSessionSnapshot({}, focusedRunId, {
                workspaceKey: resolved.workspaceKey,
                sessionKey: focusedSk,
              }));
            }
            result = {
              ok: true,
              ...(sw?.runDir ? { runDir: sw.runDir } : {}),
              ...(focusedRunId ? { runId: focusedRunId } : {}),
              workspaceKey: resolved.workspaceKey,
              ...(focusedSk ? { sessionKey: focusedSk } : {}),
            };
          } else {
            const runIdOrDir = String(params.runIdOrDir ?? 'latest');
            const liveEvents = bridge.getSessionReplayEvents ? bridge.getSessionReplayEvents(runIdOrDir) : undefined;
            if (liveEvents) {
              if (liveEvents.length > 0) emitEventsBatched(liveEvents, true, runIdOrDir);
              await bridge.switchSessionToRun(runIdOrDir);
              setLanSession(projectLanSessionSnapshot({}, sessionId()));
              result = { ok: true, runDir: bridge.runDir };
              break;
            }
            let resolvedDir = '';
            if (typeof claw.resolveRunDirectory === 'function') {
              resolvedDir = await claw.resolveRunDirectory(runIdOrDir, bridge.workspace).catch(() => '');
            }
            if (resolvedDir) await replayRunEvents(resolvedDir, runIdOrDir);
            await bridge.switchSessionToRun(runIdOrDir);
            setLanSession(projectLanSessionSnapshot({}, sessionId()));
            result = { ok: true, runDir: bridge.runDir || resolvedDir };
          }
          break;
        }
        case 'deleteRun': {
          if (isHostMode && typeof bridge.deleteRunForTarget === 'function') {
            const target = extractTargetSpec(params, remote);
            const explicitDir = !remote && typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : '';
            const res = await bridge.deleteRunForTarget(target, explicitDir);
            if (res.sessionKey) artifacts.removeRun(res.sessionKey);
            if (res.runId) artifacts.removeRun(res.runId);
            const curSubSk = typeof getSubscribedSessionKey === 'function' ? getSubscribedSessionKey() : null;
            if ((curSubSk && res.sessionKey && curSubSk === res.sessionKey) || (!curSubSk && getSubscribedRunId() === res.runId && res.workspaceKey === bridge.workspaceKey)) {
              setSubscribedRunId(null);
              if (typeof setSubscribedSessionKey === 'function') setSubscribedSessionKey(null);
            }
            if (res.runId) {
              emitFrame({
                type: 'run_deleted',
                runId: res.runId,
                workspaceKey: res.workspaceKey,
                ...(res.sessionKey ? { sessionKey: res.sessionKey } : {}),
              });
              void broadcastRunsUpdated().catch(() => {});
            }
            result = {
              ok: true,
              wasActive: Boolean(res.wasActive),
              ...(res.runId ? { runId: res.runId } : {}),
              workspaceKey: res.workspaceKey,
              ...(res.sessionKey ? { sessionKey: res.sessionKey } : {}),
            };
            break;
          }
          const targetWorkspace = typeof params.workspace === 'string' && params.workspace.trim()
            ? resolve(params.workspace.trim())
            : bridge.workspace;
          const runId = String(params.runId ?? '').trim();
          const explicitDir = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : '';
          const targetDir = safeResolveRunDir(targetWorkspace, runId, explicitDir);
          let wasActive = false;
          if (sameWorkspace(targetWorkspace, bridge.workspace) && bridge.stopSession) {
            wasActive = await bridge.stopSession(runId || targetDir, 'Session deleted');
          }
          if (existsSync(targetDir)) {
            await rm(targetDir, { recursive: true, force: true });
          }
          if (runId && typeof claw.removeRunIndexEntry === 'function') {
            await claw.removeRunIndexEntry(targetWorkspace, runId).catch(() => {});
          }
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
              if (latestMatch) await unlink(latestFile).catch(() => {});
            } catch { /* ignore corrupt latest.json */ }
          }
          if (runId && sameWorkspace(targetWorkspace, bridge.workspace)) {
            artifacts.removeRun(runId);
            if (getSubscribedRunId() === runId) setSubscribedRunId(null);
            emitFrame({ type: 'run_deleted', runId });
          }
          result = { ok: true, wasActive };
          break;
        }
        case 'getModelSettings':
        case 'getResourceSettings':
        case 'getLimitsSettings':
          if (!bridge[method]) throw new Error(`${method} unavailable`);
          result = await bridge[method]();
          break;
        case 'listModelProfiles':
          result = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          break;
        case 'getModelProfileRaw': {
          const id = String(params.id ?? '').trim();
          const found = await findProfile(id, params.scope);
          result = {
            id: found.id,
            source: found.source,
            filePath: found.filePath,
            active: found.active,
            raw: await readProfileDoc(found.filePath),
          };
          break;
        }
        case 'saveModelProfile': {
          const scope = params.scope === 'project' ? 'project' : 'global';
          const payload = params.profile;
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            throw new Error('模型配置内容无效');
          }
          const { globalDir, projectDir } = getProfileDirs();
          const previousId = typeof params.previousId === 'string' ? params.previousId.trim() : '';
          const previousScope = params.previousScope ?? scope;
          if (previousScope !== 'global' && previousScope !== 'project') throw new Error('Invalid previous scope');
          const overwrite = params.overwrite === true || (scope === previousScope && (
            previousId ? previousId === params.id : params.keepExistingApiKey === true
          ));
          let savedId;
          let savedFilePath;
          if (typeof claw.saveModelProfileFile === 'function') {
            const saved = await claw.saveModelProfileFile({
              globalDir,
              projectDir,
              scope,
              id: String(params.id ?? ''),
              raw: payload,
              keepExistingApiKey: params.keepExistingApiKey === true,
              overwrite,
              previousId,
              previousScope,
            });
            savedId = saved.id;
            savedFilePath = saved.filePath;
          } else {
            savedId = sanitizeProfileId(params.id);
            const modelsDir = join(scope === 'project' ? projectDir : globalDir, 'models');
            savedFilePath = join(modelsDir, `${savedId}.json`);
            const oldJsonc = join(modelsDir, `${savedId}.jsonc`);
            if (!overwrite && (existsSync(savedFilePath) || existsSync(oldJsonc))) throw new Error(`Model profile "${savedId}" already exists`);
            const finalPayload = structuredClone(payload);
            if (params.keepExistingApiKey === true) {
              const candidates = [];
              if (previousId) {
                const prevBase = previousScope === 'project' ? projectDir : globalDir;
                const prevId = sanitizeProfileId(previousId);
                candidates.push(join(prevBase, 'models', `${prevId}.json`), join(prevBase, 'models', `${prevId}.jsonc`));
              }
              candidates.push(savedFilePath, join(modelsDir, `${savedId}.jsonc`));
              for (const cand of candidates) {
                if (!existsSync(cand)) continue;
                try {
                  const existingDoc = await readProfileDoc(cand);
                  if (existingDoc && typeof existingDoc === 'object') {
                    if (!finalPayload.apiKey && !finalPayload.apiKeyEnv && typeof existingDoc.apiKey === 'string' && existingDoc.apiKey.trim()) {
                      finalPayload.apiKey = existingDoc.apiKey;
                    }
                    if (finalPayload.models && typeof finalPayload.models === 'object' && existingDoc.models && typeof existingDoc.models === 'object') {
                      for (const [alias, nextEntry] of Object.entries(finalPayload.models)) {
                        const prevEntry = existingDoc.models[alias];
                        if (nextEntry && typeof nextEntry === 'object' && !nextEntry.apiKey && !nextEntry.apiKeyEnv && prevEntry && typeof prevEntry.apiKey === 'string' && prevEntry.apiKey.trim()) {
                          nextEntry.apiKey = prevEntry.apiKey;
                        }
                      }
                    }
                    break;
                  }
                } catch { /* ignore unreadable candidate */ }
              }
            }
            if (typeof claw.parseModelProfileObject === 'function') {
              claw.parseModelProfileObject(savedId, finalPayload, savedFilePath, scope);
            }
            await mkdir(modelsDir, { recursive: true });
            await writeFile(savedFilePath, `${JSON.stringify(finalPayload, null, 2)}\n`, 'utf8');
            if (existsSync(oldJsonc) && savedFilePath !== oldJsonc) await unlink(oldJsonc).catch(() => {});
            if (previousId && previousScope === scope && previousId !== savedId) {
              for (const ext of ['.json', '.jsonc']) {
                const prevPath = join(modelsDir, `${sanitizeProfileId(previousId)}${ext}`);
                if (!sameWorkspace(prevPath, savedFilePath) && existsSync(prevPath)) await unlink(prevPath);
              }
            }
          }
          if (bridge.reloadResources) await bridge.reloadResources({ fromSettings: true });
          if (params.activate && bridge.switchModelProfile) await bridge.switchModelProfile(savedId, { scope });
          const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          emitFrame({
            type: 'models_updated',
            ...(isHostMode ? { workspaceKey: bridge.workspaceKey } : {}),
            models: bridge.models,
            profiles: nextProfiles,
            limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = { id: savedId, filePath: savedFilePath, profiles: nextProfiles };
          break;
        }
        case 'deleteModelProfile': {
          const id = String(params.id ?? '').trim();
          const found = await findProfile(id, params.scope);
          if (found.source === 'config') throw new Error('无法删除通过 --config 指定的单文件配置');
          if (typeof claw.deleteModelProfileFile === 'function' && (found.source === 'global' || found.source === 'project')) {
            const { globalDir, projectDir } = getProfileDirs();
            await claw.deleteModelProfileFile({ globalDir, projectDir, scope: found.source, id: found.id });
          } else {
            await unlink(found.filePath);
          }
          if (bridge.reloadResources) await bridge.reloadResources({ fromSettings: true });
          const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          emitFrame({
            type: 'models_updated',
            ...(isHostMode ? { workspaceKey: bridge.workspaceKey } : {}),
            models: bridge.models,
            profiles: nextProfiles,
            limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = { ok: true, profiles: nextProfiles };
          break;
        }
        case 'fetchRemoteModels':
          result = await fetchRemoteModels(params, claw);
          break;
        case 'switchModelProfile': {
          if (!bridge.switchModelProfile) throw new Error('switchModelProfile unavailable');
          const switchOptions = {
            scope: params.scope,
            ...(typeof params.syncAllModels === 'boolean' ? { syncAllModels: params.syncAllModels } : {}),
          };
          const profile = await bridge.switchModelProfile(String(params.profileId ?? ''), switchOptions);
          emitFrame({
            type: 'models_updated',
            ...(isHostMode ? { workspaceKey: bridge.workspaceKey } : {}),
            models: bridge.models,
            profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
            limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = profile;
          break;
        }
        case 'getLimitsConfig':
          result = bridge.getLimitsConfig ? bridge.getLimitsConfig() : {};
          break;
        case 'updateLimitsConfig': {
          if (!bridge.updateLimitsConfig) throw new Error('updateLimitsConfig unavailable');
          const updated = await bridge.updateLimitsConfig(params.patch ?? {}, {
            persist: params.persist === true, scope: params.scope, reset: params.reset === true, unset: params.unset,
          });
          emitFrame({
            type: 'models_updated',
            ...(isHostMode ? { workspaceKey: bridge.workspaceKey } : {}),
            models: bridge.models,
            profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
            limits: updated,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = updated;
          break;
        }
        case 'getCompactConfig':
          result = bridge.getCompactConfig ? await bridge.getCompactConfig() : null;
          break;
        case 'updateCompactConfig': {
          if (!bridge.updateCompactConfig) throw new Error('updateCompactConfig unavailable');
          const scope = params.scope === 'project' ? 'project' : 'global';
          const value = params.value;
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid compact configuration');
          result = await bridge.updateCompactConfig(scope, value);
          break;
        }
        case 'getResourceStatus':
          result = bridge.getResourceStatus ? bridge.getResourceStatus() : null;
          break;
        case 'toggleResource': {
          if (!bridge.toggleResource) throw new Error('toggleResource unavailable');
          const rawToggle = await bridge.toggleResource(
            params.kind,
            String(params.id ?? ''),
            typeof params.enabled === 'boolean' ? params.enabled : undefined,
            params.scope,
          );
          const nextEnabled = typeof rawToggle === 'boolean' ? rawToggle : Boolean(rawToggle?.enabled);
          const nextResources =
            rawToggle && typeof rawToggle === 'object' && 'resources' in rawToggle
              ? rawToggle.resources
              : (bridge.getResourceStatus ? bridge.getResourceStatus() : null);
          broadcastModelsUpdated(nextResources);
          result = {
            kind: params.kind,
            id: String(params.id ?? ''),
            enabled: nextEnabled,
            resources: nextResources,
          };
          break;
        }
        case 'reloadResources': {
          if (!bridge.reloadResources) throw new Error('reloadResources unavailable');
          const resources = await bridge.reloadResources({ fromSettings: params.fromSettings === true });
          broadcastModelsUpdated(resources);
          result = resources;
          break;
        }
        case 'runPluginCommand': {
          if (remote) {
            throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          }
          if (!bridge.runPluginCommand) throw new Error('runPluginCommand unavailable');
          const notifications = [];
          const rawRes = await bridge.runPluginCommand(
            String(params.name ?? ''),
            String(params.args ?? ''),
            (msg) => {
              if (typeof msg === 'string' && msg) notifications.push(msg);
            },
          );
          if (rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)) {
            result = {
              output: typeof rawRes.output === 'string' ? rawRes.output : '',
              notifications: Array.isArray(rawRes.notifications) ? rawRes.notifications : notifications,
              ...(rawRes.limits !== undefined ? { limits: rawRes.limits } : {}),
            };
          } else {
            const nextLimits = bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined;
            result = {
              output: typeof rawRes === 'string' ? rawRes : '',
              notifications,
              ...(nextLimits ? { limits: nextLimits } : {}),
            };
          }
          break;
        }
        case 'getPluginConfig': {
          if (remote) {
            throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          }
          if (!bridge.getPluginConfig) throw new Error('getPluginConfig unavailable');
          const pluginId = String(params.pluginId ?? params.id ?? '').trim();
          if (!pluginId) throw new Error('pluginId is required');
          result = await bridge.getPluginConfig(pluginId);
          break;
        }
        case 'updatePluginConfig': {
          if (remote) {
            throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          }
          if (!bridge.updatePluginConfig) throw new Error('updatePluginConfig unavailable');
          const pluginId = String(params.pluginId ?? params.id ?? '').trim();
          if (!pluginId) throw new Error('pluginId is required');
          const scope = params.scope === 'project' ? 'project' : 'global';
          const values = params.values && typeof params.values === 'object' && !Array.isArray(params.values)
            ? params.values
            : {};
          const updated = await bridge.updatePluginConfig(pluginId, scope, values, {
            ...(params.reset === true ? { reset: true } : {}),
          });
          broadcastModelsUpdated(updated?.resources);
          result = updated;
          break;
        }
        case 'createPluginScaffold': {
          if (remote) {
            throw Object.assign(new Error('Method not allowed over LAN'), { status: 403 });
          }
          if (!bridge.createPluginScaffold) throw new Error('createPluginScaffold unavailable');
          const id = String(params.id ?? '').trim();
          if (!id) throw new Error('Plugin id is required');
          const scope = params.scope === 'global' ? 'global' : 'project';
          const scaffoldResult = await bridge.createPluginScaffold({
            id,
            ...(typeof params.name === 'string' && params.name.trim() ? { name: params.name.trim() } : {}),
            ...(typeof params.description === 'string' && params.description.trim() ? { description: params.description.trim() } : {}),
            scope,
            ...(typeof params.template === 'string' && params.template.trim() ? { template: params.template.trim() } : {}),
          });
          broadcastModelsUpdated(scaffoldResult?.resources);
          result = scaffoldResult;
          break;
        }
        case 'expandSkillCommand':
        case 'expandSkill': {
          const fn = bridge.expandSkillCommand ?? bridge.expandSkill;
          if (!fn) throw new Error('expandSkillCommand unavailable');
          result = await fn(
            String(params.skillName ?? params.name ?? ''),
            params.taskText !== undefined ? String(params.taskText) : (params.args !== undefined ? String(params.args) : undefined),
          );
          break;
        }
        case 'exportTraceReport': {
          if (!bridge.exportTraceReport) throw new Error('exportTraceReport unavailable');
          const target = extractTargetSpec(params, remote);
          const targetRunId = isHostMode ? bridge.resolveEntry(target).runId : target.runId;
          result = {
            path: await bridge.exportTraceReport(
              params.outputPath ? String(params.outputPath) : undefined,
              targetRunId,
              target,
            ),
          };
          break;
        }
        case 'getFileDiff': {
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          result = await getFileDiff(ws, String(params.path ?? ''), { offset: params.offset, limit: params.limit });
          break;
        }
        case 'readWorkspaceFile': {
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          result = await readWorkspaceFile(ws, String(params.path ?? ''));
          break;
        }
        case 'listGitChangedFiles': {
          const ws = isHostMode ? bridge.resolveEntry(extractTargetSpec(params, remote)).entry.workspace : bridge.workspace;
          result = await listGitChangedFiles(ws);
          break;
        }
        case 'checkForUpdates': {
          const fallbackVersion = (typeof bridge.appVersion === 'string' && bridge.appVersion.trim())
            || (typeof claw?.APP_VERSION === 'string' && claw.APP_VERSION.trim())
            || undefined;
          const currentVersion = typeof params.currentVersion === 'string' && params.currentVersion.trim()
            ? params.currentVersion.trim()
            : fallbackVersion;
          if (typeof claw.checkForUpdates !== 'function') {
            result = {
              status: 'error',
              ...(currentVersion ? { currentVersion } : {}),
              updateAvailable: false,
              releaseUrl: 'https://github.com/clawminions/ClawMinions/releases',
              assets: [],
              checkedAt: new Date().toISOString(),
              error: 'checkForUpdates unavailable in current SDK',
            };
          } else {
            result = await claw.checkForUpdates({ currentVersion });
          }
          break;
        }
        default:
          throw new Error(`Unknown bridge RPC method: ${method}`);
      }
      if (remote) return result;
      emitFrame({ type: 'response', id, ok: true, result });
    } catch (err) {
      if (remote) throw err;
      emitFrame({
        type: 'response',
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.status ? { status: err.status } : {}),
      });
    }
  };
}
