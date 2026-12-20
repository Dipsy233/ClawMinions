import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shouldShowReconnect } from './connection-ui';

test('does not offer reconnect for revoked pairing credentials', () => {
  assert.equal(shouldShowReconnect('unauthorized', true), false);
  assert.equal(shouldShowReconnect('reconnecting', true), true);
  assert.equal(shouldShowReconnect('disconnected', true), true);
  assert.equal(shouldShowReconnect('connected', true), false);
  assert.equal(shouldShowReconnect('reconnecting', false), false);
});
