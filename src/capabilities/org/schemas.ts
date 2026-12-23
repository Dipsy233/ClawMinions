import type { JsonObject } from '../../core/types/index.js';

export const string = (args: JsonObject, key: string): string => {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a nonempty string`);
  return value;
};
export const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', properties, required, additionalProperties: false });
export const text = { type: 'string' };
export const positive = { type: 'integer', minimum: 1 };
export const grants = {
  type: 'array',
  description: 'Tool names (e.g. ["read", "edit"]) or {name, delegable?, deferred?} objects.',
  items: {
    anyOf: [
      text,
      {
        type: 'object',
        properties: { name: text, delegable: { type: 'boolean' }, deferred: { type: 'boolean' } },
        required: ['name'],
        additionalProperties: false,
      },
    ],
  },
};
export const seedFileItem = {
  type: 'object',
  properties: { path: text, startLine: positive, endLine: positive },
  required: ['path'],
  additionalProperties: false,
};
export const seedFilesSchema = {
  type: 'array',
  description: 'Optional workspace paths or {path, startLine?, endLine?} preloaded into initialMessage.',
  items: { anyOf: [text, seedFileItem] },
};
export const waitModeEnum = {
  type: 'string',
  enum: ['all', 'any'],
  description: '"all" (default) waits for every target; "any" wakes on the first settled target.',
};
export const specProperties = {
  name: text,
  brief: { type: 'string', description: 'Shared mission and interface contracts.' },
  instructions: text,
  model: text,
  writablePaths: {
    type: 'array',
    items: text,
    description: 'Paths/globs relative to the workspace root, including project subdirectories. Prefix "!" to exclude (e.g. ["app/src/", "!*.test.ts"]).',
  },
  capabilities: grants,
  contacts: {
    type: 'array',
    items: text,
    description: 'Additional live peer IDs, unique names, or "user" to connect bi-directionally.',
  },
  initialMessage: text,
};
export const configurePatchProperties = {
  ...specProperties,
  addCapabilities: {
    ...grants,
    description: 'Additive tool grants merged onto existing capabilities without revoking current tools (upgrading delegable/deferred as needed).',
  },
  addWritablePaths: {
    type: 'array',
    items: text,
    description: 'Append workspace-root-relative paths/globs to writablePaths; existing exclusions still apply.',
  },
  addContacts: {
    type: 'array',
    items: text,
    description: 'Additive live peer IDs, unique names, or "user" to connect without removing existing contacts.',
  },
  waitFor: { type: 'array', items: text, description: 'Peer IDs or unique names to await at 0 tokens before waking.' },
  waitMode: { ...waitModeEnum, description: 'Wait for all (default) or any. Without waitFor, switch an active wait in place, keeping progress.' },
};
export const stepBackSchema = {
  type: 'boolean',
  description: 'Yield immediately after launch without signaling normal sleep to waiters.',
};
export const spawnProperties = {
  ...specProperties,
  manager: {
    type: 'string',
    description: 'Live member ID/name (or peer name in the same spawn_team batch) who becomes parentId, owning configure/retire and receiving failure alerts instead of caller.',
  },
  start: {
    type: 'string',
    enum: ['now', 'standby'],
    description: '"now" (default) wakes immediately; "standby" sleeps at 0 tokens until messaged.',
  },
  waitFor: { type: 'array', items: text, description: 'Peer IDs or unique names to await at 0 tokens before waking.' },
  waitMode: waitModeEnum,
  seedFiles: seedFilesSchema,
  stepBack: stepBackSchema,
};
export const spawnSchema = schema(spawnProperties, ['name', 'instructions', 'model', 'capabilities']);
export const memberProperties = (() => {
  const { stepBack: _stepBack, ...rest } = spawnProperties;
  return rest;
})();
export const spawnTeamSchema = schema({
  brief: { type: 'string', description: 'Shared mission and interface contracts injected once across all team members.' },
  sharedCapabilities: { type: 'array', items: text, description: 'Common tool names (delegable:false) granted to every member; per-member capabilities add extra tools (including delegable:true or "bundle:<name>").' },
  seedFiles: { ...seedFilesSchema, description: 'Preload common workspace slices before member seedFiles, except standby members without waitFor.' },
  members: { type: 'array', minItems: 1, items: schema(memberProperties, ['name', 'instructions', 'model']) },
  linkPeers: { type: 'boolean', description: 'Connect batch members (default true). Sending also requires send.' },
  stepBack: stepBackSchema,
}, ['members']);
