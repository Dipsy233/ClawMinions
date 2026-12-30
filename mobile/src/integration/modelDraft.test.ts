import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  applyRemoteModelToForm,
  buildProfilePayload,
  fromRawProfile,
  rawToForm,
} from '@claw-web/lib/mobileModelDraft';
import type { RawModelProfilePayload } from '../types/lan';

test('modelDraft fromRawProfile -> buildProfilePayload losslessly preserves advanced top-level and per-alias fields', () => {
  const rawPayload: RawModelProfilePayload = {
    id: 'multi-tier-pro',
    source: 'global',
    active: true,
    hasApiKey: true,
    raw: {
      name: 'Multi-Tier Pro',
      description: '3-tier mixed provider setup with pricing & headers',
      protocol: 'openai-chat',
      baseUrl: 'https://api.openai.com/v1',
      hasApiKey: true,
      thinkingLevel: 'medium',
      thinkingField: 'reasoning_effort',
      stream: true,
      headers: {
        'X-Title': 'ClawMinions',
        'HTTP-Referer': 'https://clawminions.dev',
      },
      requestOptions: {
        temperature: 0.2,
        top_p: 0.95,
      },
      inputCostPerMillion: 2.0,
      cachedInputCostPerMillion: 0.5,
      cacheWriteCostPerMillion: 2.5,
      outputCostPerMillion: 8.0,
      defaultModel: 'planner',
      models: {
        planner: {
          model: 'gpt-4.1',
          description: 'Architect planner tier',
          contextWindowTokens: 1000000,
          maxTokens: 16384,
          thinkingLevel: 'high',
          thinkingField: 'reasoning_effort',
          stream: true,
          headers: { 'X-Tier': 'planner' },
          requestOptions: { temperature: 0.1 },
          inputCostPerMillion: 2.0,
          cachedInputCostPerMillion: 0.5,
          outputCostPerMillion: 8.0,
        },
        claude_coder: {
          protocol: 'anthropic-messages',
          baseUrl: 'https://api.anthropic.com/v1',
          apiKeyEnv: 'ANTHROPIC_API_KEY',
          model: 'claude-sonnet-4-5',
          description: 'Anthropic coding specialist',
          contextWindowTokens: 200000,
          maxTokens: 8192,
          thinkingLevel: 'medium',
          headers: { 'anthropic-beta': 'prompt-caching-2024-07-31' },
          requestOptions: { top_k: 40 },
          inputCostPerMillion: 3.0,
          cachedInputCostPerMillion: 0.3,
          cacheWriteCostPerMillion: 3.75,
          outputCostPerMillion: 15.0,
        },
      },
    },
  };

  assert.equal(rawToForm, fromRawProfile);
  const form = fromRawProfile(rawPayload);

  // Simulate user editing only maxTokens of claude_coder on mobile
  const editedForm = {
    ...form,
    aliases: form.aliases.map(row => (row.alias === 'claude_coder' ? { ...row, maxTokens: '16384' } : row)),
  };

  // Also append a fetched remote model to ensure preservedFields on existing rows remain intact
  const withRemote = applyRemoteModelToForm(editedForm, {
    id: 'openai/gpt-4.1-mini',
    ownedBy: 'openai',
    contextWindowTokens: 128000,
    maxTokens: 16384,
  });

  const built = buildProfilePayload(withRemote);
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.id, 'multi-tier-pro');
  assert.equal(built.keepExistingApiKey, true);

  // Top-level advanced fields 100% preserved
  assert.equal(built.payload.description, '3-tier mixed provider setup with pricing & headers');
  assert.equal(built.payload.thinkingLevel, 'medium');
  assert.equal(built.payload.thinkingField, 'reasoning_effort');
  assert.equal(built.payload.stream, true);
  assert.deepEqual(built.payload.headers, {
    'X-Title': 'ClawMinions',
    'HTTP-Referer': 'https://clawminions.dev',
  });
  assert.deepEqual(built.payload.requestOptions, {
    temperature: 0.2,
    top_p: 0.95,
  });
  assert.equal(built.payload.inputCostPerMillion, 2.0);
  assert.equal(built.payload.cachedInputCostPerMillion, 0.5);
  assert.equal(built.payload.cacheWriteCostPerMillion, 2.5);
  assert.equal(built.payload.outputCostPerMillion, 8.0);

  // Per-alias advanced fields 100% preserved
  const planner = built.payload.models.planner!;
  assert.equal(planner.model, 'gpt-4.1');
  assert.equal(planner.description, 'Architect planner tier');
  assert.equal(planner.contextWindowTokens, 1000000);
  assert.equal(planner.maxTokens, 16384);
  assert.equal(planner.thinkingLevel, 'high');
  assert.equal(planner.thinkingField, 'reasoning_effort');
  assert.equal(planner.stream, true);
  assert.deepEqual(planner.headers, { 'X-Tier': 'planner' });
  assert.deepEqual(planner.requestOptions, { temperature: 0.1 });
  assert.equal(planner.inputCostPerMillion, 2.0);
  assert.equal(planner.cachedInputCostPerMillion, 0.5);
  assert.equal(planner.outputCostPerMillion, 8.0);

  const claude = built.payload.models.claude_coder!;
  assert.equal(claude.protocol, 'anthropic-messages');
  assert.equal(claude.baseUrl, 'https://api.anthropic.com/v1');
  assert.equal(claude.apiKeyEnv, 'ANTHROPIC_API_KEY');
  assert.equal(claude.model, 'claude-sonnet-4-5');
  assert.equal(claude.description, 'Anthropic coding specialist');
  assert.equal(claude.contextWindowTokens, 200000);
  assert.equal(claude.maxTokens, 16384); // Updated by mobile user!
  assert.equal(claude.thinkingLevel, 'medium');
  assert.deepEqual(claude.headers, { 'anthropic-beta': 'prompt-caching-2024-07-31' });
  assert.deepEqual(claude.requestOptions, { top_k: 40 });
  assert.equal(claude.inputCostPerMillion, 3.0);
  assert.equal(claude.cachedInputCostPerMillion, 0.3);
  assert.equal(claude.cacheWriteCostPerMillion, 3.75);
  assert.equal(claude.outputCostPerMillion, 15.0);

  const added = built.payload.models['gpt-4.1-mini']!;
  assert.equal(added.model, 'openai/gpt-4.1-mini');
  assert.equal(added.contextWindowTokens, 128000);
  assert.equal(added.maxTokens, 16384);
});

test('server-side mergeLanSavedProfileWithExisting preserves desktop advanced fields & pricing when mobile omits them', async () => {
  const lanRpcPath = '../../../desktop/bridge/lan/lan-rpc.mjs';
  const lanRpcMod = (await import(/* @vite-ignore */ lanRpcPath)) as unknown;
  const { mergeLanSavedProfileWithExisting } = lanRpcMod as {
    mergeLanSavedProfileWithExisting: (
      nextProfile: Record<string, unknown>,
      oldDoc: Record<string, unknown>,
      options?: { keepExistingApiKey?: boolean },
    ) => Record<string, unknown>;
  };

  const oldDoc = {
    name: 'Desktop Pro',
    description: 'Configured on Desktop with custom headers and unit prices',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-desktop-secret-key',
    thinkingLevel: 'high',
    headers: { 'X-Org': 'ClawTeam' },
    requestOptions: { temperature: 0.15 },
    inputCostPerMillion: 2.5,
    outputCostPerMillion: 10.0,
    defaultModel: 'main',
    models: {
      main: {
        model: 'gpt-4.1',
        description: 'Main tier',
        protocol: 'openai-chat',
        thinkingLevel: 'high',
        thinkingField: 'reasoning_effort',
        headers: { 'X-Model': 'main' },
        requestOptions: { seed: 42 },
        inputCostPerMillion: 2.5,
        cachedInputCostPerMillion: 0.625,
        outputCostPerMillion: 10.0,
        maxTokens: 8192,
      },
    },
  };

  // Suppose a legacy or simplified mobile client submits only minimal fields after bumping maxTokens:
  const minimalMobileSave: Record<string, unknown> = {
    name: 'Desktop Pro',
    protocol: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'main',
    models: {
      main: {
        model: 'gpt-4.1',
        maxTokens: 16384,
      },
    },
  };

  const merged = mergeLanSavedProfileWithExisting(minimalMobileSave, oldDoc, {
    keepExistingApiKey: true,
  });

  assert.equal(merged.apiKey, 'sk-desktop-secret-key');
  assert.equal(merged.description, 'Configured on Desktop with custom headers and unit prices');
  assert.equal(merged.thinkingLevel, 'high');
  assert.deepEqual(merged.headers, { 'X-Org': 'ClawTeam' });
  assert.deepEqual(merged.requestOptions, { temperature: 0.15 });
  assert.equal(merged.inputCostPerMillion, 2.5);
  assert.equal(merged.outputCostPerMillion, 10.0);

  const mainAlias = (merged.models as Record<string, Record<string, unknown>>).main!;
  assert.equal(mainAlias.maxTokens, 16384);
  assert.equal(mainAlias.description, 'Main tier');
  assert.equal(mainAlias.thinkingLevel, 'high');
  assert.equal(mainAlias.thinkingField, 'reasoning_effort');
  assert.deepEqual(mainAlias.headers, { 'X-Model': 'main' });
  assert.deepEqual(mainAlias.requestOptions, { seed: 42 });
  assert.equal(mainAlias.inputCostPerMillion, 2.5);
  assert.equal(mainAlias.cachedInputCostPerMillion, 0.625);
  assert.equal(mainAlias.outputCostPerMillion, 10.0);
});

test('ConnectScreen parsePairingQueryParams auto-populates origin and 4-digit pairing code from QR scan URL', async () => {
  const { parsePairingQueryParams } = await import('../features/connection/transport');
  assert.deepEqual(
    parsePairingQueryParams('?pair=8421', 'http://192.168.1.55:4318', ''),
    { address: '192.168.1.55:4318', code: '8421', fromQr: true },
  );
  assert.deepEqual(
    parsePairingQueryParams('?pair=9012&host=http://10.0.0.8:4318/', 'https://app.local', '127.0.0.1:4318'),
    { address: '10.0.0.8:4318', code: '9012', fromQr: true },
  );
  assert.deepEqual(
    parsePairingQueryParams('', 'http://192.168.1.55:4318', 'http://192.168.1.20:4318'),
    { address: '192.168.1.20:4318', code: '', fromQr: false },
  );
});

test('StreamFlushScheduler coalesces 80ms model.delta ticks and accelerates when 40ms lifecycle ephemeral arrives', async () => {
  const { StreamFlushScheduler, isModelDeltaFrame } = await import('../features/connection/stream-consumer');
  assert.equal(
    isModelDeltaFrame({
      type: 'event',
      event: { seq: 1, type: 'model.delta', data: { delta: 'hi' } },
    }),
    true,
  );
  assert.equal(
    isModelDeltaFrame({
      type: 'event',
      event: { seq: 2, type: 'tool.start', data: { name: 'read' } },
    }),
    false,
  );

  const scheduler = new StreamFlushScheduler(40);
  let flushes = 0;
  scheduler.schedule(true, () => { flushes++; }, 80);
  await new Promise(r => setTimeout(r, 25));
  assert.equal(flushes, 0);
  // Urgent 40ms schedule preempts remaining >40ms wait
  scheduler.schedule(true, () => { flushes++; }, 15);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(flushes, 1);
  scheduler.clear();
});
