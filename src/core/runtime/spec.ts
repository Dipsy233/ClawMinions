import type { CapabilityRegistry } from '../capability/index.js';
import type { Minion, MinionSpec } from '../types/index.js';
import { USER_CONTACT_ID } from './actor.js';

export type GrantedSpec = MinionSpec & Pick<Minion, 'capabilities'>;

/** Validate a minion spec before it mutates runtime state. */
export function validateMinionSpec(
  spec: GrantedSpec,
  options: { registry: CapabilityRegistry; validModels?: Set<string> },
): void {
  const { registry, validModels } = options;
  if (!spec.name?.trim() || !spec.model?.trim() || typeof spec.instructions !== 'string') {
    throw new Error('Minion requires a name, model and instructions');
  }
  const normalizedName = spec.name.trim().toLowerCase();
  if (normalizedName === USER_CONTACT_ID) {
    throw new Error(`Minion name "${USER_CONTACT_ID}" is reserved for the external user contact`);
  }
  if (normalizedName === 'system') {
    throw new Error('Minion name "system" is reserved for runtime notices');
  }
  if (spec.initialMessage !== undefined && typeof spec.initialMessage !== 'string') {
    throw new Error('Minion initialMessage must be a string');
  }
  if (spec.brief !== undefined && typeof spec.brief !== 'string') {
    throw new Error('Minion brief must be a string');
  }
  if (spec.writablePaths !== undefined) {
    if (!Array.isArray(spec.writablePaths) || spec.writablePaths.some(p => typeof p !== 'string' || !p.trim())) {
      throw new Error('Minion writablePaths must be an array of nonempty strings');
    }
  }
  if (spec.waitMode !== undefined && spec.waitMode !== 'all' && spec.waitMode !== 'any') {
    throw new Error(`Invalid waitMode "${String(spec.waitMode)}"; expected "all" or "any"`);
  }
  if (validModels && !validModels.has(spec.model)) {
    throw new Error(`Unknown model alias "${spec.model}". Configured aliases: ${[...validModels].join(', ')}`);
  }
  registry.validate(spec.capabilities);
}
