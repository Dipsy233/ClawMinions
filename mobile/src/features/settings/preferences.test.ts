import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ACCENT_THEMES,
  APPEARANCE_MODES,
  DEFAULT_MOBILE_SETTINGS,
  applyMobileSettingsToDocument,
  loadMobileSettings,
  normalizeMobileSettings,
  saveMobileSettings,
} from './preferences';

function memoryStorage() {
  const bag = new Map<string, string>();
  return {
    getItem: (key: string) => bag.get(key) ?? null,
    setItem: (key: string, value: string) => { bag.set(key, value); },
  };
}

const custom = {
  appearance: 'light' as const,
  theme: 'orange' as const,
  language: 'en' as const,
  avatarPreset: 'kaomoji' as const,
  defaultShowTraces: true,
  fontScale: 'comfortable' as const,
  codeFontScale: 'compact' as const,
  reducedMotion: true,
  hapticAlerts: false,
  enterToSend: true,
  autoFollowDmTarget: false,
  resetDirectedTargetAfterSend: false,
};

test('mobile settings normalize invalid input and persist cleanly', () => {
  const storage = memoryStorage();
  assert.deepEqual(loadMobileSettings(storage), DEFAULT_MOBILE_SETTINGS);
  assert.deepEqual(normalizeMobileSettings({
    fontScale: 'giant', codeFontScale: 'toString', appearance: 'auto', language: 'other', defaultShowTraces: 'yes',
  }), DEFAULT_MOBILE_SETTINGS);
  for (const { id: appearance } of APPEARANCE_MODES) {
    assert.equal(normalizeMobileSettings({ appearance }).appearance, appearance);
  }
  for (const { id: theme } of ACCENT_THEMES) {
    assert.equal(normalizeMobileSettings({ theme }).theme, theme);
  }

  saveMobileSettings(custom, storage);
  assert.deepEqual(loadMobileSettings(storage), custom);
  assert.equal(DEFAULT_MOBILE_SETTINGS.theme, 'yellow');
  assert.equal(DEFAULT_MOBILE_SETTINGS.language, 'zh');
  assert.equal(DEFAULT_MOBILE_SETTINGS.avatarPreset, 'kaomoji');
  assert.equal(DEFAULT_MOBILE_SETTINGS.autoFollowDmTarget, true);
  assert.equal(DEFAULT_MOBILE_SETTINGS.resetDirectedTargetAfterSend, true);
});

test('mobile settings ignore retired style fields without losing other stored preferences', () => {
  const storage = memoryStorage();
  for (const crewStyle of ['stack', 'inline', 'compact']) {
    const legacy = { ...custom, wordStyle: 'ship', crewStyle };
    storage.setItem('clawminions.mobile.settings.v1', JSON.stringify(legacy));
    const loaded = loadMobileSettings(storage);
    assert.deepEqual(loaded, custom);
    assert.equal(Object.hasOwn(loaded, 'wordStyle'), false);
    assert.equal(Object.hasOwn(loaded, 'crewStyle'), false);

    saveMobileSettings(legacy, storage);
    assert.deepEqual(JSON.parse(storage.getItem('clawminions.mobile.settings.v1')!), custom);
  }
});

test('mobile settings retire old accent and avatar values with safe defaults', () => {
  assert.deepEqual(normalizeMobileSettings({ ...custom, theme: 'reef', avatarPreset: 'claw' }), {
    ...custom,
    theme: 'yellow',
    avatarPreset: 'kaomoji',
  });
  assert.deepEqual(ACCENT_THEMES.map(theme => theme.id), ['yellow', 'orange', 'pink', 'green']);
  assert.equal(ACCENT_THEMES.find(theme => theme.id === 'orange')?.swatch, '#ff7b5c');
  const storage = memoryStorage();
  const legacy = { ...custom, avatarPreset: 'minimal' as const };
  storage.setItem('clawminions.mobile.settings.v1', JSON.stringify(legacy));
  const loaded = loadMobileSettings(storage);
  assert.deepEqual(loaded, custom);
  saveMobileSettings(loaded, storage);
  assert.deepEqual(JSON.parse(storage.getItem('clawminions.mobile.settings.v1')!), custom);
});

test('mobile settings apply neutral document attributes and keep yellow as the default', () => {
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const properties = new Map<string, string>();
  const root = {
    dataset: {} as Record<string, string>,
    style: { setProperty: (name: string, value: string) => { properties.set(name, value); } },
  };
  const themeMeta = new Map<string, string>();
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      documentElement: root,
      querySelector: () => ({ setAttribute: (name: string, value: string) => { themeMeta.set(name, value); } }),
    },
  });
  try {
    applyMobileSettingsToDocument(custom);
    assert.deepEqual(root.dataset, {
      appearance: 'light', theme: 'orange', fontScale: 'comfortable', lang: 'en', motion: 'reduced',
    });
    assert.equal(properties.get('--ui-font-size'), '15px');
    assert.equal(properties.get('--code-font-size'), '12px');
    assert.equal(themeMeta.get('content'), '#f7f8fa');

    applyMobileSettingsToDocument(DEFAULT_MOBILE_SETTINGS);
    assert.equal(Object.hasOwn(root.dataset, 'theme'), false);
    assert.equal(Object.hasOwn(root.dataset, 'wordStyle'), false);
  } finally {
    applyMobileSettingsToDocument(DEFAULT_MOBILE_SETTINGS);
    if (previousDocument) Object.defineProperty(globalThis, 'document', previousDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
});
