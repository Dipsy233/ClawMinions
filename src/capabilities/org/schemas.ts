import type { JsonObject } from '../../core/types/index.js';

export const string = (args: JsonObject, key: string): string => {
  const value = args[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${key} must be a nonempty string`);
  return value;
};
export const schema = (properties: JsonObject, required: string[] = []): JsonObject => ({ type: 'object', properties, required, additionalProperties: false });
export const text = { type: 'string' };
const positive = { type: 'integer', minimum: 1 };
const strings = { type: 'array', items: text };
const grants = {
  type: 'array',
  description: 'Tool names, or {name, delegable?, deferred?}.',
  items: { anyOf: [text, schema({ name: text, delegable: { type: 'boolean' }, deferred: { type: 'boolean' } }, ['name'])] },
};
const seedFiles = {
  type: 'array',
  description: 'UTF-8 workspace files preloaded into its first message (caller needs read).',
  items: { anyOf: [text, schema({ path: text, startLine: positive, endLine: positive }, ['path'])] },
};
export const waitModeEnum = { type: 'string', enum: ['all', 'any'], description: '"all" (default) or "any".' };
const specProperties = {
  name: text,
  instructions: text,
  model: text,
  capabilities: grants,
  contacts: { ...strings, description: 'Who this member can message. May include "user".' },
  writablePaths: { ...strings, description: 'Paths it may write. "!" excludes.' },
  initialMessage: { ...text, description: 'Its first message.' },
};
export const configurePatchProperties = {
  ...specProperties,
  brief: text,
  addCapabilities: { ...grants, description: 'Additional tools without replacing existing grants.' },
  addWritablePaths: { ...strings, description: 'Additional writable paths. Existing exclusions still apply.' },
  addContacts: { ...strings, description: 'Add two-way contacts without removing existing ones. May include "user".' },
  waitFor: { ...strings, description: 'Members to wait for. An empty list clears the wait.' },
  waitMode: { ...waitModeEnum, description: '"all" (default) or "any". Without waitFor, keeps current progress.' },
};
const member = schema({
  ...specProperties,
  manager: { ...text, description: 'Who manages it. Defaults to you.' },
  seedFiles,
  start: { type: 'string', enum: ['now', 'standby'], description: '"now" (default) or "standby" until messaged.' },
  waitFor: { ...strings, description: 'Start after these members sleep.' },
  waitMode: waitModeEnum,
}, ['name', 'instructions', 'model']);
export const hireSchema = schema({
  members: { type: 'array', minItems: 1, items: member },
  brief: { ...text, description: 'Shared instructions for the new members.' },
  sharedCapabilities: { ...strings, description: 'Tool names granted to all new members, non-delegable by default.' },
  seedFiles: { ...seedFiles, description: 'UTF-8 files for all except standby members without waitFor (caller needs read).' },
  linkPeers: { type: 'boolean', description: 'Connect the new members to each other. Default true.' },
  stepBack: { type: 'boolean', description: 'End your wake after hiring, without counting as sleep.' },
}, ['members']);
