import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MOBILE_SETTINGS,
  loadMobileSettings,
  normalizeMobileSettings,
  saveMobileSettings,
} from './settings';

test('mobile settings normalize invalid input and persist cleanly', () => {
  const bag = new Map<string, string>();
  const storage = {
    getItem: (key: string) => bag.get(key) ?? null,
    setItem: (key: string, value: string) => { bag.set(key, value); },
  };

  assert.deepEqual(loadMobileSettings(storage), DEFAULT_MOBILE_SETTINGS);
  assert.deepEqual(normalizeMobileSettings({ fontScale: 'giant', defaultShowTraces: 'yes' }), DEFAULT_MOBILE_SETTINGS);

  const custom = {
    appearance: 'light' as const,
    theme: 'reef' as const,
    wordStyle: 'ship' as const,
    language: 'en' as const,
    avatarPreset: 'claw' as const,
    defaultShowTraces: true,
    fontScale: 'comfortable' as const,
    codeFontScale: 'compact' as const,
    reducedMotion: true,
    hapticAlerts: false,
    enterToSend: true,
    autoFollowDmTarget: false,
    resetDirectedTargetAfterSend: false,
  };
  saveMobileSettings(custom, storage);
  assert.deepEqual(loadMobileSettings(storage), custom);
  assert.equal(DEFAULT_MOBILE_SETTINGS.wordStyle, 'plain');
  assert.equal(DEFAULT_MOBILE_SETTINGS.language, 'zh');
  assert.equal(DEFAULT_MOBILE_SETTINGS.avatarPreset, 'kaomoji');
  assert.equal(DEFAULT_MOBILE_SETTINGS.autoFollowDmTarget, true);
  assert.equal(DEFAULT_MOBILE_SETTINGS.resetDirectedTargetAfterSend, true);
});
