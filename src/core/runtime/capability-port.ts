import type { Minion, RuntimePort } from '../types/index.js';
import type { RuntimeContext } from './context.js';

/** A capability may act only as its invoking member, within the invoking wake. */
export function bindCapabilityPort(
  rt: RuntimeContext,
  id: string,
  assertActive: (readOnly?: boolean) => void,
): RuntimePort {
  const host = rt.asPort();
  const caller = (claimed: string): string => {
    assertActive();
    if (claimed !== id) throw new Error('Cannot act as another minion');
    return id;
  };
  // Host methods return detached views. Never pass another member's private
  // history or failure detail to capabilities, even through a mutation result.
  const metadata = (member: Minion): Minion => {
    member.history = [];
    delete member.compact;
    // Display the live manager; parentId still governs direct-child access.
    if (member.parentId) member.manager = rt.manager(member);
    if (member.lastError && member.id !== id && member.parentId !== id) member.lastError = '[redacted]';
    return member;
  };
  const metadataOnly = { includeHistory: false };
  return {
    get rootId() { assertActive(true); return host.rootId; },
    list() { assertActive(true); return host.list(metadataOnly).map(metadata); },
    get(ref) { assertActive(true); return metadata(host.get(ref, metadataOnly)); },
    getGate() { assertActive(); return host.getGate(); },
    async spawn(actor, ...args) { return metadata(await host.spawn(caller(actor), ...args)); },
    async spawnTeam(actor, ...args) { return (await host.spawnTeam(caller(actor), ...args)).map(metadata); },
    async configure(actor, ...args) { return metadata(await host.configure(caller(actor), ...args)); },
    async retire(actor, ...args) { return host.retire(caller(actor), ...args); },
    send: (actor, ...args) => host.send(caller(actor), ...args),
    sendMany: (actor, ...args) => host.sendMany(caller(actor), ...args),
    wait: (actor, ...args) => host.wait(caller(actor), ...args),
    sleep: actor => host.sleep(caller(actor)),
    setGate: (actor, ...args) => host.setGate(caller(actor), ...args),
    askUser: (actor, ...args) => host.askUser(caller(actor), ...args),
    complete: (actor, ...args) => host.complete(caller(actor), ...args),
    resetHistory: (actor, ...args) => host.resetHistory(caller(actor), ...args),
    activateCapabilities: (actor, ...args) => host.activateCapabilities(caller(actor), ...args),
  };
}
