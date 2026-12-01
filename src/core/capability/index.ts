import type { Capability, CapabilityDefinition, CapabilityGrant } from '../types/index.js';

/** Registry and delegation checks are provider- and transport-independent. */
export class CapabilityRegistry {
  private readonly entries = new Map<string, Capability>();

  constructor(capabilities: Capability[]) {
    for (const capability of capabilities) {
      if (!capability.name || this.entries.has(capability.name)) {
        throw new Error(`Duplicate or empty capability: ${capability.name}`);
      }
      this.entries.set(capability.name, capability);
    }
  }

  validate(grants: CapabilityGrant[]): void {
    const names = new Set<string>();
    for (const grant of grants) {
      if (!this.entries.has(grant.name)) throw new Error(`Unknown capability: ${grant.name}`);
      if (names.has(grant.name)) throw new Error(`Duplicate capability grant: ${grant.name}`);
      if (typeof grant.delegable !== 'boolean') throw new Error(`Invalid delegation flag: ${grant.name}`);
      names.add(grant.name);
    }
  }

  assertDelegable(actor: CapabilityGrant[], requested: CapabilityGrant[]): void {
    this.validate(requested);
    for (const grant of requested) {
      if (!actor.some(held => held.name === grant.name && held.delegable)) {
        throw new Error(`Capability is not delegable by actor: ${grant.name}`);
      }
    }
  }

  require(grants: CapabilityGrant[], name: string): Capability {
    const capability = this.entries.get(name);
    if (!capability || !grants.some(grant => grant.name === name)) {
      throw new Error(`Capability not held: ${name}`);
    }
    return capability;
  }

  definitions(grants: CapabilityGrant[]): CapabilityDefinition[] {
    return grants.map(grant => {
      const { name, description, parameters } = this.require(grants, grant.name);
      return { name, description, parameters: structuredClone(parameters) };
    });
  }
}
