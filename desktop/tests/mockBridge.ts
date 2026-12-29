import type { Page } from '@playwright/test';

/** Mock only the native IPC boundary: production transport, reducers and UI still run. */
export async function mockBridge(page: Page, initial: { readyOverrides?: Record<string, unknown>; rpcResults?: Record<string, unknown> } = {}) {
  await page.addInitScript((initial) => {
    const w = window as any;
    const callbacks = new Map<number, Function>();
    const listeners = new Map<string, number[]>();
    let seq = 0;
    const state = { runId: 'qa-original-run', rootId: 'root', goal: '离线验收任务', status: 'stopped', minions: [{ id: 'root', name: '验收领队', status: 'idle', parentId: null, model: 'qa' }] };
    const emit = (event: string, payload: unknown) => (listeners.get(event) ?? []).forEach(id => callbacks.get(id)?.({ event, id, payload }));
    const frame = (payload: unknown) => emit('claw://message', payload);
    const ready = () => frame({ type: 'ready', payload: { workspace: 'C:/qa-workspace', projectName: 'qa-workspace', runDir: '', models: {}, globalModelsDir: 'C:/global/models', projectModelsDir: 'C:/qa-workspace/.clawminions/models', profiles: [], limits: {}, resources: null, ...w.__qa.readyOverrides, recentRuns: [{ runId: 'qa-original-run', directory: 'qa-original-run', status: 'stopped', goal: '离线验收任务', updatedAt: new Date().toISOString() }], gitFiles: [] } });
    w.__qa = { readyOverrides: initial.readyOverrides, rpcResults: initial.rpcResults ?? {}, calls: [] as any[], frame, emit, failRestore: false, omitSnapshot: false, holdRestore: false, release: null as Function | null };
    w.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback(fn: Function) { const id = ++seq; callbacks.set(id, fn); return id; },
      unregisterCallback(id: number) { callbacks.delete(id); },
      async invoke(cmd: string, args: any = {}) {
        if (cmd === 'plugin:event|listen') { const ids = listeners.get(args.event) ?? []; ids.push(args.handler); listeners.set(args.event, ids); return args.handler; }
        if (cmd === 'get_default_workspace') return 'C:/qa-workspace';
        if (cmd === 'plugin:dialog|open') return w.__qa.pickedFolder ?? null;
        if (cmd === 'bridge_start') { setTimeout(ready, 5); return; }
        if (cmd !== 'bridge_send') return false;
        const { id, method, params } = args.message;
        w.__qa.calls.push({ method, params });
        if (w.__qa.exitOnMethod === method) return emit('claw://exit', { closed: true });
        if (w.__qa.rejectMethod === method) return frame({ type: 'response', id, ok: false, error: 'QA请求被拒绝' });
        const respond = (result: unknown = { ok: true }) => frame({ type: 'response', id, ok: true, result });
        if (Object.prototype.hasOwnProperty.call(w.__qa.rpcResults, method)) {
          respond(w.__qa.rpcResults[method]);
          return;
        }
        if (method === 'getMemberProfile') {
          respond(params.minionId === 'root'
            ? { minionId: 'root', source: 'original', initialInstructions: '为离线验收任务制定执行计划。' }
            : { minionId: params.minionId, source: 'unavailable' });
          return;
        }
        if (method === 'switchSessionToRun' || method === 'getRunSnapshot') {
          const restore = () => {
            if (w.__qa.failRestore) { frame({ type: 'response', id, ok: false, error: 'QA恢复失败' }); return; }
            if (method === 'getRunSnapshot') {
              respond(w.__qa.omitSnapshot
                ? { runId: params?.runId || 'qa-original-run', events: [], running: false }
                : { runId: state.runId, runDir: 'C:/qa-workspace/.clawminions/runs/qa-original-run', state, events: [], running: false });
              return;
            }
            if (!w.__qa.omitSnapshot) frame({ type: 'state', state });
            respond({ ok: true, runDir: 'C:/qa-workspace/.clawminions/runs/qa-original-run' });
          };
          if (w.__qa.holdRestore) w.__qa.release = restore; else setTimeout(restore, 5);
        } else if (method === 'listRecentRuns') respond([{ runId: 'qa-original-run', directory: 'qa-original-run', status: 'stopped', goal: '离线验收任务', updatedAt: new Date().toISOString() }]);
        else if (method === 'listWorkspacesRuns') respond([{ workspace: 'C:/qa-workspace', name: 'qa-workspace', runs: [{ runId: 'qa-original-run', directory: 'qa-original-run', status: 'stopped', goal: '离线验收任务', updatedAt: new Date().toISOString() }] }]);
        else if (method === 'listGitChangedFiles') respond([]);
        else if (method === 'getModelSettings') respond({ globalIds: [], globalFile: 'global-model.json', projectFile: 'project-model.json' });
        else if (method === 'getLimitsSettings') respond({ global: {}, project: {}, globalFile: 'global-limits.json', projectFile: 'project-limits.json' });
        else if (method === 'getResourceSettings') respond({ global: {}, project: {}, globalFile: 'global-resources.json', projectFile: 'project-resources.json' });
        else if (method === 'getCompactConfig') respond({ global: { enabled: true, thresholdPercent: 80, maxRequests: 20 }, project: {}, globalFile: 'global.json', projectFile: 'project.json' });
        else if (method === 'getResourceStatus') respond(null);
        else if (method === 'fetchRemoteModels') respond({ models: [], endpointUsed: 'https://qa.invalid/models' });
        else if (method === 'checkForUpdates') respond(w.__qa.updateResult ?? { status: 'not-published', currentVersion: '0.1.0', updateAvailable: false, releaseUrl: 'https://github.com/Dipsy233/ClawMinions/releases', assets: [], checkedAt: new Date().toISOString() });
        else respond();
      },
    };
  }, initial);
}
export async function activateMockRun(page: Page) {
  const toggle = page.getByRole('button', { name: '历史会话与工作区', exact: true });
  if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.click();
  const runs = page.getByRole('complementary', { name: '历史会话', exact: true });
  await runs.locator('.ws-run').filter({ hasText: '离线验收任务' }).click();
  await page.getByRole('banner').getByText('离线验收任务').waitFor({ state: 'visible' });
}
export async function emitFrame(page: Page, frame: unknown) { await page.evaluate(frame => (window as any).__qa.frame(frame), frame); }
export async function exitBridge(page: Page) { await page.evaluate(() => (window as any).__qa.emit('claw://exit', { closed: true })); }
export async function calls(page: Page) { return page.evaluate(() => (window as any).__qa.calls as {method: string; params: any}[]); }
