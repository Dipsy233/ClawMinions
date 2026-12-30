import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../helpers/bundle.mjs';
const result = await build({ entryPoints: ['desktop/src/bridge/bridgeSession.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const {
  BridgeSession,
  isBridgeReady,
  isBridgeLoading,
  shouldAcceptRunFrame,
  shouldSurfaceBridgeError,
  shouldResetOnRunDeleted,
} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));

const chatModelResult = await build({
  entryPoints: ['src/presentation/web/lib/chatModel.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  alias: { '@claw-view': './src/presentation/view/index.ts' },
});
const { resolveDefaultDmTarget, resolveLastDmSenderId } = await import(
  'data:text/javascript;base64,' + Buffer.from(chatModelResult.outputFiles[0].text).toString('base64')
);

const prefResult = await build({
  entryPoints: ['src/presentation/web/lib/preferences.ts'],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const {
  DEFAULT_USER_PREFERENCES,
  loadUserPreferences,
  normalizeUserPreferences,
  selectPreferenceProject,
  getUserPreferences,
  applyTypographyPreferences,
  saveUserPreferences,
  updateUserPreferences,
  resetUserPreferences,
} = await import('data:text/javascript;base64,' + Buffer.from(prefResult.outputFiles[0].text).toString('base64'));

test('reconnect blocks sends until restoration completes and retains a failed run for retry', async () => {
  const session = new BridgeSession();
  session.begin('old-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  let finish;
  const restored = session.restore(async runId => {
    assert.equal(runId, 'old-run');
    await new Promise(resolve => { finish = resolve; });
  });
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  finish();
  assert.equal(await restored, true);
  assert.doesNotThrow(() => session.assertReady());
  session.begin('old-run');
  await assert.rejects(session.restore(async () => { throw new Error('missing run'); }), /missing run/);
  assert.equal(session.pendingRun, 'old-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  await session.restore(async () => {});
  assert.doesNotThrow(() => session.assertReady());
});

test('stale restoration cannot enable sends or fail a newer connection', async () => {
  const session = new BridgeSession();
  session.begin('old-run');
  let rejectOld;
  const oldRecovery = session.restore(() => new Promise((_, reject) => { rejectOld = reject; }));
  session.begin('new-run');
  rejectOld(new Error('old pipe closed'));
  assert.equal(await oldRecovery, false);
  assert.equal(session.pendingRun, 'new-run');
  assert.throws(() => session.assertReady(), /会话正在恢复/);
  await session.restore(async runId => assert.equal(runId, 'new-run'));
  session.disconnect();
  assert.throws(() => session.assertReady(), /会话正在恢复/);
});

test('strict runId focus isolation rejects background frames on blank canvas and scopes bridge_error/run_deleted', () => {
  assert.equal(shouldAcceptRunFrame('', 'bg-run'), false);
  assert.equal(shouldAcceptRunFrame('active-run', 'bg-run'), false);
  assert.equal(shouldAcceptRunFrame('active-run', 'active-run'), true);
  assert.equal(shouldAcceptRunFrame('active-run', undefined), true);

  assert.equal(shouldSurfaceBridgeError('active-run', 'bg-run'), false);
  assert.equal(shouldSurfaceBridgeError('', 'bg-run'), false);
  assert.equal(shouldSurfaceBridgeError('active-run', 'active-run'), true);
  assert.equal(shouldSurfaceBridgeError('', undefined), true);

  assert.equal(shouldResetOnRunDeleted('active-run', 'bg-run'), false);
  assert.equal(shouldResetOnRunDeleted('', 'active-run'), false);
  assert.equal(shouldResetOnRunDeleted('active-run', 'active-run'), true);

  assert.equal(isBridgeReady({ kind: 'ready' }), true);
  assert.equal(isBridgeReady({ kind: 'booting', stage: 'ipc' }), false);
  assert.equal(isBridgeLoading({ kind: 'booting', stage: 'hydrating' }), true);
  assert.equal(isBridgeLoading({ kind: 'switching_workspace', targetWorkspace: '/tmp/ws' }), true);
  assert.equal(isBridgeLoading({ kind: 'error', message: 'boom', pendingRunId: null }), false);
});

test('autoFollowDmTarget resolves latest live DM sender and falls back to leader when retired or disabled', () => {
  const view = {
    runId: 'r1',
    goal: 'test',
    status: 'running',
    order: ['minion-0', 'minion-1', 'minion-2'],
    members: {
      'minion-0': { id: 'minion-0', name: 'orchestrator', status: 'idle', isRoot: true },
      'minion-1': { id: 'minion-1', name: 'frontend', status: 'running' },
      'minion-2': { id: 'minion-2', name: 'retired-bot', status: 'retired' },
    },
    items: [
      { seq: 1, at: 1, from: 'minion-1', to: 'user', kind: 'msg', text: '前端完成' },
      { seq: 2, at: 2, from: 'minion-2', to: 'user', kind: 'msg', text: '旧消息' },
      { seq: 3, at: 3, from: 'minion-0', to: 'minion-1', kind: 'msg', text: '内部协作' },
    ],
  };
  // minion-2 is retired, so latest live DM sender must be minion-1
  assert.equal(resolveLastDmSenderId(view), 'minion-1');
  assert.equal(resolveDefaultDmTarget(view, true, '__root__'), 'minion-1');
  // When autoFollowDmTarget is disabled, always default to leader (root)
  assert.equal(resolveDefaultDmTarget(view, false, '__root__'), 'minion-0');
});

test('desktop user preferences persist cleanly and default autoFollowDmTarget & resetDirectedTargetAfterSend to true', () => {
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
  };
  assert.equal(DEFAULT_USER_PREFERENCES.autoFollowDmTarget, true);
  assert.equal(DEFAULT_USER_PREFERENCES.resetDirectedTargetAfterSend, true);
  assert.equal(DEFAULT_USER_PREFERENCES.syncAllModelsOnProfileSwitch, true);
  assert.deepEqual(loadUserPreferences(storage), DEFAULT_USER_PREFERENCES);
  const updated = {
    ...DEFAULT_USER_PREFERENCES,
    autoFollowDmTarget: false,
    resetDirectedTargetAfterSend: false,
    syncAllModelsOnProfileSwitch: false,
    dmSoundEnabled: false,
  };
  saveUserPreferences(updated, storage);
  assert.deepEqual(loadUserPreferences(storage), updated);
});

test('member list position defaults to top and accepts only supported persisted values', () => {
  assert.equal(DEFAULT_USER_PREFERENCES.memberListPosition, 'top');
  for (const memberListPosition of ['top', 'sidebar']) {
    const store = new Map();
    const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
    saveUserPreferences({ ...DEFAULT_USER_PREFERENCES, memberListPosition }, storage);
    assert.equal(loadUserPreferences(storage).memberListPosition, memberListPosition);
  }
  for (const memberListPosition of [undefined, null, '', 'left', 'compact', true, 1]) {
    assert.equal(normalizeUserPreferences({ memberListPosition }).memberListPosition, 'top');
    assert.equal(normalizeUserPreferences({ memberListPosition }, {
      ...DEFAULT_USER_PREFERENCES, memberListPosition: 'sidebar',
    }).memberListPosition, 'sidebar');
  }
});

test('member list position follows sparse project overrides, workspace switching and reset', t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const original = getUserPreferences();
  const store = new Map();
  globalThis.window = { localStorage: {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key),
  } };
  globalThis.document = { documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } } };
  t.after(() => {
    try {
      selectPreferenceProject('');
      updateUserPreferences(original, 'global');
    } finally {
      globalThis.document = previousDocument;
      globalThis.window = previousWindow;
    }
  });
  updateUserPreferences({ memberListPosition: 'sidebar' }, 'global');
  selectPreferenceProject('/sidebar-one');
  assert.equal(getUserPreferences().memberListPosition, 'sidebar');
  updateUserPreferences({ memberListPosition: 'top' }, 'project');
  assert.deepEqual(JSON.parse(store.get('clawminions.desktop.preferences.v1.project:/sidebar-one')), { memberListPosition: 'top' });
  selectPreferenceProject('/sidebar-two');
  assert.equal(getUserPreferences().memberListPosition, 'sidebar');
  selectPreferenceProject('/sidebar-one');
  assert.equal(getUserPreferences().memberListPosition, 'top');
  resetUserPreferences('project');
  assert.equal(getUserPreferences().memberListPosition, 'sidebar');
  assert.equal(store.has('clawminions.desktop.preferences.v1.project:/sidebar-one'), false);
  updateUserPreferences({ memberListPosition: 'top' }, 'global');
  assert.equal(getUserPreferences().memberListPosition, 'top');
  store.set('clawminions.desktop.preferences.v1.project:/invalid-position', JSON.stringify({ memberListPosition: 'left', dmSoundEnabled: false }));
  selectPreferenceProject('/invalid-position');
  assert.equal(getUserPreferences().memberListPosition, 'top');
  updateUserPreferences({ autoFollowDmTarget: false }, 'project');
  assert.deepEqual(JSON.parse(store.get('clawminions.desktop.preferences.v1.project:/invalid-position')),
    { dmSoundEnabled: false, autoFollowDmTarget: false });
});

test('obsolete preference fields and values are ignored without discarding unrelated settings', () => {
  const raw = { wordStyle: 'ship', theme: 'reef', avatarPreset: 'claw', language: 'en',
    dmSoundEnabled: false, resetDirectedTargetAfterSend: false, uiFontScale: 'comfortable' };
  const normalized = normalizeUserPreferences(raw);
  assert.deepEqual(normalized, { ...DEFAULT_USER_PREFERENCES, language: 'en',
    dmSoundEnabled: false, resetDirectedTargetAfterSend: false, uiFontScale: 'comfortable' });
  for (const crewStyle of ['stack', 'inline', 'compact']) {
    for (const avatarPreset of ['claw', 'minimal']) {
      const oldPreferences = { ...raw, avatarPreset, crewStyle };
      assert.deepEqual(normalizeUserPreferences(oldPreferences), normalized);
      const store = new Map([['clawminions.desktop.preferences.v1', JSON.stringify(oldPreferences)]]);
      const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) };
      assert.deepEqual(loadUserPreferences(storage), normalized);
      saveUserPreferences(normalized, storage);
      const saved = JSON.parse(store.get('clawminions.desktop.preferences.v1'));
      assert.equal(saved.avatarPreset, 'kaomoji');
      assert.equal('wordStyle' in saved, false);
      assert.equal('crewStyle' in saved, false);
    }
  }
  assert.equal(normalizeUserPreferences({ theme: 'orange' }).theme, 'orange');
  assert.equal(normalizeUserPreferences({ theme: 'reef' }, { ...DEFAULT_USER_PREFERENCES, theme: 'pink' }).theme, 'pink');
});

test('project preferences ignore removed fields and typography does not write obsolete DOM attributes', t => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const raw = { wordStyle: 'ship', theme: 'reef', avatarPreset: 'minimal', codeFontScale: 'comfortable', dmSoundEnabled: false };
  const store = new Map();
  globalThis.window = { localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) } };
  t.after(() => { globalThis.document = previousDocument; selectPreferenceProject(''); globalThis.window = previousWindow; });
  for (const crewStyle of ['stack', 'inline', 'compact']) {
    const workspace = `/legacy-ui-settings-${crewStyle}`;
    const key = `clawminions.desktop.preferences.v1.project:${workspace}`;
    store.set(key, JSON.stringify({ ...raw, crewStyle }));
    selectPreferenceProject(workspace);
    assert.equal(getUserPreferences().codeFontScale, 'comfortable');
    assert.equal(getUserPreferences().dmSoundEnabled, false);
    assert.equal(getUserPreferences().theme, 'yellow');
    assert.equal(getUserPreferences().avatarPreset, 'kaomoji');
    assert.equal('wordStyle' in getUserPreferences(), false);
    assert.equal('crewStyle' in getUserPreferences(), false);
    updateUserPreferences({ autoFollowDmTarget: false }, 'project');
    assert.deepEqual(JSON.parse(store.get(key)), {
      codeFontScale: 'comfortable', dmSoundEnabled: false, autoFollowDmTarget: false,
    });
  }
  const values = {};
  const dataset = {};
  globalThis.document = { documentElement: { dataset, style: { setProperty: (key, value) => { values[key] = value; } } } };
  applyTypographyPreferences(getUserPreferences());
  assert.deepEqual(values, { '--ui-font-size': '14px', '--code-font-size': '14px' });
  assert.deepEqual(dataset, {});
});

const scrollBuild = await build({ entryPoints: ['src/presentation/web/lib/scrollFollow.ts'], bundle: true, write: false, format: 'esm', platform: 'node' });
const { ScrollFollowState } = await import('data:text/javascript;base64,' + Buffer.from(scrollBuild.outputFiles[0].text).toString('base64'));

test('ScrollFollowState detaches immediately on upward wheel/drag and never traps user during streaming updates', () => {
  const sf = new ScrollFollowState(true);
  // 1. Explicit "scroll to bottom" sets short guard
  sf.beginExplicitPin(1000, 180);
  // Programmatic scroll lands at bottom
  assert.deepEqual(sf.onScroll({ scrollHeight: 2000, scrollTop: 1400, clientHeight: 600 }, 1010), {
    pinned: true,
    repin: false,
    consumedProgrammatic: true,
  });

  // 2. User scrolls up with mouse wheel: guard is cancelled immediately, pinned becomes false
  sf.onUserDetach();
  assert.equal(sf.pinned, false);
  // Auto-follow during streaming must now refuse to jump back to bottom
  assert.equal(sf.beginAutoFollow(), false);
  const awayScroll = sf.onScroll({ scrollHeight: 2000, scrollTop: 800, clientHeight: 600 }, 1050);
  assert.equal(awayScroll.pinned, false);
  assert.equal(awayScroll.repin, false);

  // 3. Even if user scrolls back to bottom and streaming auto-follows, NO sticky guard is set
  const backBottom = sf.onScroll({ scrollHeight: 2000, scrollTop: 1380, clientHeight: 600 }, 1200);
  assert.equal(backBottom.pinned, true);
  assert.equal(sf.beginAutoFollow(), true);
  // If a user upward scroll happens in the very next tick (before rAF clears programmatic), it STILL detaches cleanly
  const immediateUp = sf.onScroll({ scrollHeight: 2100, scrollTop: 1100, clientHeight: 600 }, 1205);
  assert.equal(immediateUp.pinned, false);
  assert.equal(immediateUp.repin, false);
});
