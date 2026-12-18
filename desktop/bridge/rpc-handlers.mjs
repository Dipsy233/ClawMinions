/**
 * Desktop NDJSON Bridge — RPC method router.
 *
 * Keeps all desktop/shared RPC command handlers in one cohesive module while
 * server.mjs owns lifecycle, stdio framing, subscription filtering, and LAN wiring.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import {
  sameWorkspace,
  safeResolveRunDir,
  getFileDiff,
  readWorkspaceFile,
  listGitChangedFiles,
} from './workspace-files.mjs';
import {
  computeEventsLastSeq,
  projectLanSessionSnapshot,
  slimStateForUi,
} from './lan-projector.mjs';
import { sanitizeProfileId, fetchRemoteModels } from './remote-models.mjs';

export function createBridgeRpcHandler({
  bridge,
  claw,
  artifacts,
  getLan,
  lanStatus,
  sessionId,
  getSubscribedRunId,
  setSubscribedRunId,
  setLanSession,
  emitFrame,
  rawStdoutWrite,
  emitEventsBatched,
  replayRunEvents,
  refreshLanRecentRuns,
  broadcastRunsUpdated,
  broadcastModelsUpdated,
  buildSnapshot,
  loadRawRunSnapshot,
  getProfileDirs,
  readProfileDoc,
}) {
  return async function handleRpc(msg, remote = false) {
    const { id, method, params = {} } = msg;
    const lan = getLan();
    try {
      let result;
      switch (method) {
        case 'getLanStatus':
          result = lanStatus();
          break;
        case 'startLan':
          await refreshLanRecentRuns(false);
          await lan.start();
          result = lanStatus();
          break;
        case 'stopLan':
          await lan.stop();
          result = lanStatus();
          break;
        case 'rotateLanPairing':
          lan.rotatePairing();
          result = lanStatus();
          break;
        case 'revokeLanClient':
          lan.revoke(String(params.clientId ?? ''));
          result = lanStatus();
          break;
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
            lastSeq: computeEventsLastSeq(raw.events, raw.lastSeq),
            running: Boolean(raw.running),
          };
          break;
        }
        case 'subscribeRun': {
          const rawTarget = params.runId;
          const nextRunId = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget.trim() : null;
          setSubscribedRunId(nextRunId);
          let resyncRequired = false;
          const sinceSeq = typeof params.sinceSeq === 'number' && Number.isSafeInteger(params.sinceSeq) && params.sinceSeq >= 0
            ? params.sinceSeq
            : null;
          if (nextRunId && sinceSeq !== null) {
            let delta;
            if (typeof bridge.getRunEventsSince === 'function') {
              delta = bridge.getRunEventsSince(nextRunId, sinceSeq);
            }
            if (Array.isArray(delta)) {
              if (delta.length > 0) {
                rawStdoutWrite(`${JSON.stringify({ type: 'events_batch', runId: nextRunId, events: delta, replay: false })}\n`);
              }
            } else {
              try {
                const raw = await loadRawRunSnapshot(nextRunId);
                const missed = Array.isArray(raw.events)
                  ? raw.events.filter((ev) => typeof ev?.seq === 'number' && ev.seq > sinceSeq)
                  : [];
                if (missed.length > 0) {
                  rawStdoutWrite(`${JSON.stringify({ type: 'events_batch', runId: nextRunId, events: missed, replay: false })}\n`);
                } else if (computeEventsLastSeq(raw.events, raw.lastSeq) > sinceSeq) {
                  resyncRequired = true;
                }
              } catch {
                resyncRequired = true;
              }
            }
          }
          result = { ok: true, runId: getSubscribedRunId(), ...(resyncRequired ? { resyncRequired: true } : {}) };
          break;
        }
        case 'startGoal': {
          if (!bridge.startGoal) throw new Error('startGoal unavailable');
          if (typeof params.goal !== 'string' || !params.goal.trim() || params.goal.length > 20000) {
            throw new Error('Invalid goal');
          }
          const detached = remote || params.detached === true;
          const createdRunId = await bridge.startGoal(params.goal.trim(), detached ? { detached: true } : undefined);
          const resolvedRunId = typeof createdRunId === 'string' && createdRunId ? createdRunId : sessionId();
          result = {
            ok: true,
            ...(resolvedRunId ? { runId: resolvedRunId } : {}),
            ...(bridge.runDir ? { runDir: bridge.runDir } : {}),
          };
          break;
        }
        case 'startNewSession':
          if (!bridge.startNewSession) throw new Error('startNewSession unavailable');
          if (params.goal !== undefined && (typeof params.goal !== 'string' || params.goal.length > 20000)) {
            throw new Error('Invalid goal');
          }
          await bridge.startNewSession(typeof params.goal === 'string' && params.goal.trim() ? params.goal.trim() : undefined);
          result = { ok: true };
          break;
        case 'replyQuestion': {
          const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
          void Promise.resolve(bridge.replyQuestion(String(params.answer ?? ''), targetRunId)).catch((err) => {
            emitFrame({
              type: 'bridge_error',
              ...(targetRunId ? { runId: targetRunId } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          });
          result = { ok: true, ...(targetRunId ? { runId: targetRunId } : {}) };
          break;
        }
        case 'continueRun': {
          const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
          const detached = remote || params.detached === true || Boolean(targetRunId);
          void bridge.continueRun(
            String(params.followUp ?? ''),
            {
              ...(typeof params.maxTokens === 'number' ? { maxTokens: params.maxTokens } : {}),
              ...(typeof params.maxTurns === 'number' ? { maxTurns: params.maxTurns } : {}),
              ...(params.targetId ? { targetId: String(params.targetId) } : {}),
              ...(params.onlyTarget === true ? { onlyTarget: true } : {}),
              ...(targetRunId ? { runId: targetRunId } : {}),
              ...(detached ? { detached: true } : {}),
            },
          ).catch((err) => {
            emitFrame({
              type: 'bridge_error',
              ...(targetRunId ? { runId: targetRunId } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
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
        case 'stopMinion': {
          if (!bridge.stopMinion) throw new Error('stopMinion unavailable');
          const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
          const targetId = String(params.targetId ?? '').trim();
          if (!targetId) throw new Error('targetId is required');
          result = await bridge.stopMinion(
            targetId,
            params.reason ? String(params.reason) : 'Stopped by user',
            targetRunId,
          );
          break;
        }
        case 'retryMinion': {
          if (!bridge.retryMinion) throw new Error('retryMinion unavailable');
          const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
          const targetId = String(params.targetId ?? '').trim();
          if (!targetId) throw new Error('targetId is required');
          void Promise.resolve(bridge.retryMinion(targetId, targetRunId)).catch((err) => {
            emitFrame({
              type: 'bridge_error',
              ...(targetRunId ? { runId: targetRunId } : {}),
              error: err instanceof Error ? err.message : String(err),
            });
          });
          result = { ok: true, minionId: targetId, ...(targetRunId ? { runId: targetRunId } : {}) };
          break;
        }
        case 'compactMinion': {
          if (!bridge.compactMinion) throw new Error('compactMinion unavailable');
          const targetRunId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined;
          const targetId = typeof params.targetId === 'string' && params.targetId.trim() ? params.targetId.trim() : undefined;
          result = await bridge.compactMinion(targetId, {
            ...(targetRunId ? { runId: targetRunId } : {}),
            ...(params.resumeAfter === true ? { resumeAfter: true } : {}),
          });
          break;
        }
        case 'exportRunArchive': {
          if (remote) throw new Error('exportRunArchive is only available on desktop');
          const runId = String(params.runId ?? '').trim();
          if (!runId) throw new Error('runId is required');
          const explicitDir = typeof params.directory === 'string' && params.directory.trim() ? params.directory.trim() : undefined;
          const archive = typeof bridge.exportRunArchive === 'function'
            ? await bridge.exportRunArchive(runId, explicitDir)
            : typeof claw.exportRunArchive === 'function'
              ? await (async () => {
                  if (typeof bridge.flushSession === 'function') {
                    await bridge.flushSession(explicitDir || runId).catch(() => {});
                  }
                  return claw.exportRunArchive({
                    workspace: bridge.workspace,
                    runId,
                    ...(explicitDir ? { directory: explicitDir } : {}),
                    appVersion: bridge.appVersion,
                  });
                })()
              : (() => { throw new Error('exportRunArchive unavailable'); })();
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
          const summary = typeof bridge.importRunArchive === 'function'
            ? await bridge.importRunArchive(archivePayload)
            : typeof claw.importRunArchive === 'function'
              ? await claw.importRunArchive({ workspace: bridge.workspace, archive: archivePayload })
              : (() => { throw new Error('importRunArchive unavailable'); })();
          await broadcastRunsUpdated();
          result = { ok: true, run: summary };
          break;
        }
        case 'listRecentRuns':
          result = bridge.listRecentRuns ? await bridge.listRecentRuns() : [];
          break;
        case 'listWorkspacesRuns':
        case 'listWorkspaceRuns': {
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
          result = await Promise.all(
            unique.map(async (wsPath) => {
              const runs = typeof claw.listRecentRuns === 'function'
                ? await claw.listRecentRuns(wsPath).catch(() => [])
                : wsPath === bridge.workspace && bridge.listRecentRuns
                  ? await bridge.listRecentRuns().catch(() => [])
                  : [];
              return { workspace: wsPath, name: basename(wsPath) || wsPath, runs };
            }),
          );
          break;
        }
        case 'switchSessionToRun': {
          if (!bridge.switchSessionToRun) throw new Error('switchSessionToRun unavailable');
          const runIdOrDir = String(params.runIdOrDir ?? 'latest');
          const liveEvents = bridge.getSessionReplayEvents ? bridge.getSessionReplayEvents(runIdOrDir) : undefined;
          if (liveEvents) {
            if (liveEvents.length > 0) emitEventsBatched(liveEvents, true);
            await bridge.switchSessionToRun(runIdOrDir);
            setLanSession(projectLanSessionSnapshot({}, sessionId()));
            result = { ok: true, runDir: bridge.runDir };
            break;
          }
          let resolvedDir = '';
          if (typeof claw.resolveRunDirectory === 'function') {
            resolvedDir = await claw.resolveRunDirectory(runIdOrDir, bridge.workspace).catch(() => '');
          }
          if (resolvedDir) await replayRunEvents(resolvedDir);
          await bridge.switchSessionToRun(runIdOrDir);
          setLanSession(projectLanSessionSnapshot({}, sessionId()));
          result = { ok: true, runDir: bridge.runDir || resolvedDir };
          break;
        }
        case 'deleteRun': {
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
        case 'listModelProfiles':
          result = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          break;
        case 'getModelProfileRaw': {
          const id = String(params.id ?? '').trim();
          const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          const found = profiles.find((p) => p.id === id);
          if (!found) throw new Error(`未找到配置 "${id}"`);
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
              overwrite: true,
              ...(typeof params.previousId === 'string' && params.previousId.trim() ? { previousId: params.previousId.trim() } : {}),
              ...(params.previousScope === 'project' || params.previousScope === 'global' ? { previousScope: params.previousScope } : {}),
            });
            savedId = saved.id;
            savedFilePath = saved.filePath;
          } else {
            savedId = sanitizeProfileId(params.id);
            const modelsDir = join(scope === 'project' ? projectDir : globalDir, 'models');
            savedFilePath = join(modelsDir, `${savedId}.json`);
            if (typeof claw.parseModelProfileObject === 'function') {
              claw.parseModelProfileObject(savedId, payload, savedFilePath, scope);
            }
            await mkdir(modelsDir, { recursive: true });
            const oldJsonc = join(modelsDir, `${savedId}.jsonc`);
            if (existsSync(oldJsonc) && savedFilePath !== oldJsonc) await unlink(oldJsonc).catch(() => {});
            if (typeof params.previousId === 'string' && params.previousId.trim() && params.previousId.trim() !== savedId) {
              const prevBase = params.previousScope === 'project' ? projectDir : globalDir;
              for (const ext of ['.json', '.jsonc']) {
                const prevPath = join(prevBase, 'models', `${params.previousId.trim()}${ext}`);
                if (existsSync(prevPath)) await unlink(prevPath).catch(() => {});
              }
            }
            await writeFile(savedFilePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
          }
          if (bridge.reloadResources) await bridge.reloadResources();
          if (params.activate && bridge.switchModelProfile) await bridge.switchModelProfile(savedId);
          const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          emitFrame({
            type: 'models_updated',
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
          const profiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          const found = profiles.find((p) => p.id === id);
          if (!found) throw new Error(`未找到配置 "${id}"`);
          if (found.source === 'config') throw new Error('无法删除通过 --config 指定的单文件配置');
          if (typeof claw.deleteModelProfileFile === 'function' && (found.source === 'global' || found.source === 'project')) {
            const { globalDir, projectDir } = getProfileDirs();
            await claw.deleteModelProfileFile({ globalDir, projectDir, scope: found.source, id: found.id });
          } else {
            await unlink(found.filePath);
          }
          if (bridge.reloadResources) await bridge.reloadResources();
          const nextProfiles = bridge.listModelProfiles ? bridge.listModelProfiles() : [];
          emitFrame({
            type: 'models_updated',
            models: bridge.models,
            profiles: nextProfiles,
            limits: bridge.getLimitsConfig ? bridge.getLimitsConfig() : undefined,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = { ok: true, profiles: nextProfiles };
          break;
        }
        case 'fetchRemoteModels':
          result = await fetchRemoteModels(params, claw.redactSecrets);
          break;
        case 'switchModelProfile': {
          if (!bridge.switchModelProfile) throw new Error('switchModelProfile unavailable');
          const switchOptions = typeof params.syncAllModels === 'boolean'
            ? { syncAllModels: params.syncAllModels }
            : undefined;
          const profile = await bridge.switchModelProfile(String(params.profileId ?? ''), switchOptions);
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
        case 'getLimitsConfig':
          result = bridge.getLimitsConfig ? bridge.getLimitsConfig() : {};
          break;
        case 'updateLimitsConfig': {
          if (!bridge.updateLimitsConfig) throw new Error('updateLimitsConfig unavailable');
          const updated = await bridge.updateLimitsConfig(params.patch ?? {}, Boolean(params.persist));
          emitFrame({
            type: 'models_updated',
            models: bridge.models,
            profiles: bridge.listModelProfiles ? bridge.listModelProfiles() : [],
            limits: updated,
            resources: bridge.getResourceStatus ? bridge.getResourceStatus() : undefined,
          });
          result = updated;
          break;
        }
        case 'getCompactConfig':
          result = bridge.getCompactConfig ? bridge.getCompactConfig() : null;
          break;
        case 'updateCompactConfig': {
          if (!bridge.updateCompactConfig) throw new Error('updateCompactConfig unavailable');
          const scope = params.scope === 'project' ? 'project' : 'global';
          const value = params.value && typeof params.value === 'object' && !Array.isArray(params.value) ? params.value : {};
          result = await bridge.updateCompactConfig(scope, value);
          break;
        }
        case 'getResourceStatus':
          result = bridge.getResourceStatus ? bridge.getResourceStatus() : null;
          break;
        case 'toggleResource': {
          if (!bridge.toggleResource) throw new Error('toggleResource unavailable');
          const toggled = await bridge.toggleResource(
            params.kind,
            String(params.id ?? ''),
            typeof params.enabled === 'boolean' ? params.enabled : undefined,
          );
          broadcastModelsUpdated(toggled.resources);
          result = toggled;
          break;
        }
        case 'reloadResources': {
          if (!bridge.reloadResources) throw new Error('reloadResources unavailable');
          const resources = await bridge.reloadResources();
          broadcastModelsUpdated(resources);
          result = resources;
          break;
        }
        case 'runPluginCommand': {
          if (!bridge.runPluginCommand) throw new Error('runPluginCommand unavailable');
          result = await bridge.runPluginCommand(String(params.name ?? ''), String(params.args ?? ''));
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
          result = {
            path: await bridge.exportTraceReport(
              params.outputPath ? String(params.outputPath) : undefined,
              typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim() : undefined,
            ),
          };
          break;
        }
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
            : undefined;
          if (typeof claw.checkForUpdates !== 'function') {
            result = {
              status: 'error',
              currentVersion: currentVersion ?? '0.2.0',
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
      emitFrame({ type: 'response', id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };
}
