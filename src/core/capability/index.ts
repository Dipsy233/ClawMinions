import type { Capability, CapabilityDefinition, CapabilityGrant } from '../types/index.js';

const BUNDLE_PREFIX = 'bundle:';

/** Registry and delegation checks are provider- and transport-independent. */
export class CapabilityRegistry {
  private readonly entries = new Map<string, Capability>();
  private readonly bundles = new Map<string, string[]>();

  constructor(capabilities: Capability[]) {
    for (const capability of capabilities) {
      if (!capability.name || this.entries.has(capability.name)) {
        throw new Error(`Duplicate or empty capability: ${capability.name}`);
      }
      this.entries.set(capability.name, capability);
      if (capability.bundle) {
        let list = this.bundles.get(capability.bundle);
        if (!list) { list = []; this.bundles.set(capability.bundle, list); }
        list.push(capability.name);
      }
    }
  }

  /** Expand shorthand "bundle:<name>" grants into concrete capabilities, deduplicating while preserving flags. */
  expandGrants(grants: CapabilityGrant[]): CapabilityGrant[] {
    if (!Array.isArray(grants)) throw new Error('capabilities must be an array');
    const expanded: CapabilityGrant[] = [];
    const seen = new Map<string, number>();
    for (const grant of grants) {
      if (!grant || typeof grant !== 'object' || typeof grant.name !== 'string') {
        throw new Error('Invalid capability grant');
      }
      if (grant.name.startsWith(BUNDLE_PREFIX)) {
        const bundleName = grant.name.slice(BUNDLE_PREFIX.length).trim();
        const members = this.bundles.get(bundleName);
        if (!members?.length) throw new Error(`Unknown capability bundle: ${bundleName}`);
        for (const memberName of members) {
          const item: CapabilityGrant = {
            name: memberName,
            delegable: grant.delegable,
            ...(grant.deferred === true ? { deferred: true } : {}),
          };
          const existing = seen.get(memberName);
          if (existing === undefined) {
            seen.set(memberName, expanded.length);
            expanded.push(item);
          } else {
            expanded[existing] = {
              name: memberName,
              delegable: expanded[existing]!.delegable || item.delegable,
              ...(expanded[existing]!.deferred && item.deferred ? { deferred: true } : {}),
            };
          }
        }
        continue;
      }
      if (seen.has(grant.name)) throw new Error(`Duplicate capability grant: ${grant.name}`);
      seen.set(grant.name, expanded.length);
      expanded.push({
        name: grant.name,
        delegable: grant.delegable,
        ...(grant.deferred === true ? { deferred: true } : {}),
      });
    }
    return expanded;
  }

  validate(grants: CapabilityGrant[]): void {
    const names = new Set<string>();
    for (const grant of grants) {
      if (!this.entries.has(grant.name)) throw new Error(`Unknown capability: ${grant.name}`);
      if (names.has(grant.name)) throw new Error(`Duplicate capability grant: ${grant.name}`);
      if (typeof grant.delegable !== 'boolean') throw new Error(`Invalid delegation flag: ${grant.name}`);
      if (grant.deferred !== undefined && typeof grant.deferred !== 'boolean') {
        throw new Error(`Invalid deferred flag: ${grant.name}`);
      }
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

  /** Project active (non-deferred) capabilities to tool definitions sent to the model. */
  definitions(grants: CapabilityGrant[]): CapabilityDefinition[] {
    return grants
      .filter(grant => grant.deferred !== true)
      .map(grant => {
        const { name, description, parameters, readOnly, bundle } = this.require(grants, grant.name);
        return {
          name,
          description,
          parameters: structuredClone(parameters),
          ...(readOnly ? { readOnly: true } : {}),
          ...(bundle ? { bundle } : {}),
        };
      });
  }

  /** Summarize held deferred capabilities grouped by bundle name for zero-schema catalog disclosure. */
  deferredBundles(grants: CapabilityGrant[]): Array<{ bundle: string; count: number; tools: string[] }> {
    const grouped = new Map<string, string[]>();
    for (const grant of grants) {
      if (grant.deferred !== true) continue;
      const cap = this.entries.get(grant.name);
      if (!cap) continue;
      const bundle = cap.bundle ?? 'other';
      let tools = grouped.get(bundle);
      if (!tools) { tools = []; grouped.set(bundle, tools); }
      tools.push(cap.name);
    }
    return [...grouped.entries()].map(([bundle, tools]) => ({ bundle, count: tools.length, tools }));
  }

  bundleOf(name: string): string | undefined {
    return this.entries.get(name)?.bundle;
  }
}
