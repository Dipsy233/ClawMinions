import type { Capability, CapabilityDefinition, CapabilityGrant } from '../types/index.js';

const BUNDLE_PREFIX = 'bundle:';
const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Registry and delegation checks are provider- and transport-independent. */
export class CapabilityRegistry {
  private readonly entries = new Map<string, Capability>();
  private readonly aliases = new Map<string, string>();
  private readonly definitionCache = new Map<string, CapabilityDefinition>();
  private readonly bundles = new Map<string, string[]>();
  private readonly memberDefaults = new Set<string>();

  constructor(capabilities: Capability[], defaultSend = false) {
    for (const capability of capabilities) {
      if (!capability.name || this.entries.has(capability.name)) {
        throw new Error(`Duplicate or empty capability: ${capability.name}`);
      }
      this.entries.set(capability.name, capability);
      const builtinSleep = capability.name === 'sleep' && capability.builtinSleep === true;
      const builtinSend = defaultSend && capability.name === 'send' && capability.builtinSend === true;
      if (builtinSleep || builtinSend) this.memberDefaults.add(capability.name);
      this.definitionCache.set(capability.name, {
        name: capability.name,
        description: capability.description,
        parameters: structuredClone(capability.parameters),
        ...(builtinSleep && { builtinSleep: true }),
        ...(builtinSend && { builtinSend: true }),
        ...(capability.readOnly !== undefined && { readOnly: capability.readOnly }),
        ...(capability.bundle ? { bundle: capability.bundle } : {}),
      });
      if (capability.bundle) {
        let list = this.bundles.get(capability.bundle);
        if (!list) { list = []; this.bundles.set(capability.bundle, list); }
        list.push(capability.name);
      }
    }
    for (const capability of capabilities) {
      for (const alias of capability.aliases ?? []) {
        if (!alias || this.entries.has(alias) || this.aliases.has(alias)) continue;
        this.aliases.set(alias, capability.name);
      }
    }
  }

  /** Resolve a canonical or legacy/alternate capability name to its registered canonical name. */
  resolveName(name: string): string {
    return this.entries.has(name) ? name : (this.aliases.get(name) ?? name);
  }

  /** Expand shorthand "bundle:<name>" grants into concrete capabilities, normalizing aliases and deduplicating while preserving flags. */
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
      const canonical = this.resolveName(grant.name);
      const item: CapabilityGrant = {
        name: canonical,
        delegable: grant.delegable,
        ...(grant.deferred === true ? { deferred: true } : {}),
      };
      const existing = seen.get(canonical);
      if (existing === undefined) {
        seen.set(canonical, expanded.length);
        expanded.push(item);
      } else {
        expanded[existing] = {
          name: canonical,
          delegable: expanded[existing]!.delegable || item.delegable,
          ...(expanded[existing]!.deferred && item.deferred ? { deferred: true } : {}),
        };
      }
    }
    return expanded;
  }

  get defaultSend(): boolean { return this.memberDefaults.has('send'); }

  /** Activate registered member defaults after alias and bundle expansion, preserving explicit delegation flags. */
  memberGrants(grants: CapabilityGrant[] = []): CapabilityGrant[] {
    const expanded = this.expandGrants(grants);
    for (const name of this.memberDefaults) {
      const grant = expanded.find(g => g.name === name);
      if (grant) delete grant.deferred;
      else expanded.push({ name, delegable: false });
    }
    return expanded;
  }

  validate(grants: CapabilityGrant[]): void {
    const names = new Set<string>();
    for (const grant of grants) {
      const canonical = this.resolveName(grant.name);
      if (!this.entries.has(canonical)) {
        throw new Error(`Unknown capability: ${grant.name}. Known: ${[...this.entries.keys()].sort(asciiCompare).join(', ')}`);
      }
      if (names.has(canonical)) throw new Error(`Duplicate capability grant: ${canonical}`);
      if (typeof grant.delegable !== 'boolean') throw new Error(`Invalid delegation flag: ${grant.name}`);
      if (grant.deferred !== undefined && typeof grant.deferred !== 'boolean') {
        throw new Error(`Invalid deferred flag: ${grant.name}`);
      }
      names.add(canonical);
    }
  }

  assertDelegable(actor: CapabilityGrant[], requested: CapabilityGrant[], existing?: CapabilityGrant[]): void {
    this.validate(requested);
    const retained = existing && new Map(existing.map(g => [this.resolveName(g.name), g]));
    for (const grant of requested) {
      const canonical = this.resolveName(grant.name);
      // The member already has this action. Granting onward delegation still requires authority.
      if (this.memberDefaults.has(canonical) && !grant.delegable && !grant.deferred) continue;
      const prev = retained?.get(canonical);
      if (prev && prev.delegable === grant.delegable && !!prev.deferred === !!grant.deferred) continue;
      if (!actor.some(held => this.resolveName(held.name) === canonical && held.delegable)) {
        const delegable = actor.filter(h => h.delegable && h.deferred !== true).map(h => this.resolveName(h.name))
          .filter(name => !this.memberDefaults.has(name)).sort(asciiCompare);
        throw new Error(`Capability is not delegable by actor: ${grant.name}${delegable.length ? `. Delegable: ${delegable.join(', ')}` : ''}`);
      }
    }
  }

  require(grants: CapabilityGrant[], name: string): Capability {
    const canonical = this.resolveName(name);
    const capability = this.entries.get(canonical);
    if (!capability || !grants.some(grant => this.resolveName(grant.name) === canonical)) {
      const held = grants.filter(g => g.deferred !== true).map(g => this.resolveName(g.name)).sort(asciiCompare);
      throw new Error(`Capability not held: ${name}${held.length ? `. Held: ${held.join(', ')}` : ''}`);
    }
    return capability;
  }

  /** Project active (non-deferred) capabilities in deterministic ASCII order so cross-member tool schemas share KV prefix cache. */
  definitions(grants: CapabilityGrant[]): CapabilityDefinition[] {
    return grants
      .filter(grant => grant.deferred !== true)
      .map(grant => {
        const canonical = this.resolveName(grant.name);
        this.require(grants, canonical);
        return this.definitionCache.get(canonical)!;
      })
      .sort((a, b) => asciiCompare(a.name, b.name));
  }

  /** Summarize held deferred capabilities grouped by bundle name in deterministic order for zero-schema catalog disclosure. */
  deferredBundles(grants: CapabilityGrant[]): Array<{ bundle: string; count: number; tools: string[] }> {
    const grouped = new Map<string, string[]>();
    for (const grant of grants) {
      if (grant.deferred !== true) continue;
      const canonical = this.resolveName(grant.name);
      const cap = this.entries.get(canonical);
      if (!cap) continue;
      const bundle = cap.bundle ?? 'other';
      let tools = grouped.get(bundle);
      if (!tools) { tools = []; grouped.set(bundle, tools); }
      tools.push(cap.name);
    }
    return [...grouped.entries()]
      .sort((a, b) => asciiCompare(a[0], b[0]))
      .map(([bundle, tools]) => ({ bundle, count: tools.length, tools: tools.sort(asciiCompare) }));
  }

  /** A bundle grant expands to every registered member, including tools already activated. */
  delegableBundles(grants: CapabilityGrant[]): string[] {
    const allowed = new Set(grants.filter(g => g.delegable).map(g => this.resolveName(g.name)));
    return [...this.bundles]
      .filter(([, tools]) => tools.every(name => allowed.has(name)))
      .map(([bundle]) => bundle)
      .sort(asciiCompare);
  }

  bundleOf(name: string): string | undefined {
    return this.entries.get(this.resolveName(name))?.bundle;
  }
}
