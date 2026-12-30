import assert from 'node:assert/strict';
import test from 'node:test';
import { EXAMPLE_MODEL_PROFILE_TEXT, parseModelProfileObject } from '../../../src/config/index.ts';
import { parseJsonc } from '../../../src/shared/jsonc.ts';
import * as protocols from '../../../src/shared/model-protocol.ts';
import * as desktop from '../../../src/presentation/web/lib/modelDraft.ts';
import * as mobile from '../../../src/presentation/web/lib/mobileModelDraft.ts';
import { createLanProjector } from '../../bridge/lan/lan-projector.mjs';
import { mergeLanSavedProfileWithExisting } from '../../bridge/lan/lan-rpc.mjs';
import { fetchRemoteModels } from '../../bridge/rpc/remote-models.mjs';

const projector = createLanProjector({ bridge: {}, claw: {}, getSessionId: () => '' });
const forms = raw => [
  desktop.rawToFormDraft('example', 'global', raw),
  mobile.fromRawProfile(projector.projectLanRawProfilePayload({ id: 'example', source: 'global', raw })),
];
function save(form, raw) {
  if ('mode' in form) return desktop.formDraftToPayload(form).payload;
  const result = mobile.buildProfilePayload(form);
  assert.equal(result.ok, true, result.error);
  assert.doesNotMatch(JSON.stringify(result.payload), /private-test/);
  return mergeLanSavedProfileWithExisting(result.payload, raw, result);
}

test('both editors keep inherited fields live in the shipped multi-alias example', () => {
  const raw = parseJsonc(EXAMPLE_MODEL_PROFILE_TEXT);
  raw.thinkingLevel = 'low';
  for (const form of forms(raw)) {
    assert.equal(form.aliases.find(a => a.alias === 'manager').model, raw.model);
    assert.equal(form.aliases.find(a => a.alias === 'worker').contextWindowTokens, '128000');
    const saved = save(form, raw);
    assert.deepEqual(saved, raw);
    saved.model = 'changed';
    const effective = parseModelProfileObject('example', saved, 'example.json', 'global');
    assert.equal(effective.models.manager.model, 'changed');
    assert.equal(effective.models.worker.model, 'changed');
    assert.equal(effective.models.planner.model, raw.models.planner.model);
  }
});

test('mixed-provider edits never promote the first alias or erase explicit empty credentials', () => {
  const raw = {
    name: 'Mixed', defaultModel: 'first', model: 'example', apiKey: 'private-test-key',
    models: {
      first: { protocol: 'GEMINI', baseUrl: 'https://example.org', apiKey: '', model: 'example' },
      second: { protocol: 'anthropic', headers: { 'X-Test': 'private-test-header' } },
    },
  };
  for (const form of forms(raw)) {
    assert.equal(form.protocol, 'openai-chat');
    assert.equal(form.baseUrl, protocols.defaultBaseUrl('openai-chat'));
    assert.deepEqual(save(form, raw), raw);
    Object.assign(form, desktop.changeProtocol(form, 'google-gemini'));
    assert.equal(form.baseUrl, protocols.defaultBaseUrl('google-gemini'));
    assert.deepEqual(save(form, raw), { ...raw, protocol: 'google-gemini' });
  }
});

test('both editors can clear explicit token overrides and keep custom endpoints', () => {
  const raw = {
    name: 'Example', protocol: 'Google', baseUrl: 'https://example.org', defaultModel: 'a',
    model: 'shared', contextWindowTokens: 8192, maxTokens: 1024,
    models: { a: { contextWindowTokens: 8192, maxTokens: 512, requestOptions: { temperature: 0 } } },
  };
  for (const form of forms(raw)) {
    assert.equal(form.protocol, 'google-gemini');
    assert.deepEqual(save(form, raw), raw);
    assert.equal(mobile.changeProtocol(form, 'openai-chat').baseUrl, raw.baseUrl);
    Object.assign(form.aliases[0], { model: 'new', contextWindowTokens: '', maxTokens: '' });
    assert.deepEqual(save(form, raw).models.a, { model: 'new', requestOptions: { temperature: 0 } });
  }
});

test('catalog lookup and old forms without inheritance metadata use the same protocol defaults', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ models: [{ name: 'models/example' }] }));
  const result = await fetchRemoteModels({ protocol: 'google_generative_ai' }, protocols);
  assert.equal(result.endpointUsed, 'https://generativelanguage.googleapis.com/v1beta/models');
  assert.equal(result.models[0].id, 'example');
  for (const form of [desktop.makeBlankForm(), mobile.makeBlankForm()]) {
    form.id = 'fresh';
    form.aliases[0].model = 'example';
    Object.assign(form, desktop.changeProtocol(form, 'google-gemini'));
    const saved = save(form, {});
    assert.equal(saved.models.default.model, 'example');
    assert.equal(`${saved.baseUrl}/models`, result.endpointUsed);
  }
});
