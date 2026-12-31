import { hydrateFromState, type RunView } from '@claw-view';
import type { RuntimeSnapshot } from '../../types/lan';

export type { RuntimeSnapshot } from '../../types/lan';
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));
const bounded = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

/** Parse the deliberately narrow LAN runtime projection. Unknown/raw state fields are discarded. */
export function parseRuntimeSnapshot(value: unknown): RuntimeSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PC 运行状态快照格式错误');
  const input = value as Record<string, unknown>;
  if (input.type !== 'session_snapshot' || !(input.runId === '' || bounded(input.runId, 256)) ||
      !(input.status === null || bounded(input.status, 48)) || !Array.isArray(input.members) || input.members.length > 200) {
    throw new Error('PC 运行状态快照格式错误');
  }
  const members = input.members.map((raw: unknown) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('PC 运行状态快照格式错误');
    const member = raw as Record<string, unknown>;
    if (!bounded(member.id, 128) || !(member.name === null || bounded(member.name, 128)) ||
        !(member.status === null || bounded(member.status, 48))) throw new Error('PC 运行状态快照格式错误');
    return {
      id: member.id, name: member.name, status: member.status,
      ...(typeof member.retryable === 'boolean' ? { retryable: member.retryable } : {}),
    };
  });
  const snapshot: RuntimeSnapshot = { runId: input.runId, status: input.status, members };
  const ids = new Set(members.map(member => member.id));
  if (typeof input.rootId === 'string' && ids.has(input.rootId)) snapshot.rootId = input.rootId;
  const memberIds = (value: unknown): string[] => Array.isArray(value)
    ? value.slice(0, 200).filter(id => ids.has(id))
    : [];
  const askingActors = memberIds(input.askingActors);
  if (askingActors.length) snapshot.askingActors = askingActors;
  if (isRecord(input.pendingMessages)) {
    snapshot.pendingMessages = {};
    for (const id of ids) {
      const count = input.pendingMessages[id];
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) snapshot.pendingMessages[id] = count;
    }
  }
  if (isRecord(input.waitStates)) {
    snapshot.waitStates = {};
    for (const id of ids) {
      const wait = input.waitStates[id];
      if (!isRecord(wait)) continue;
      const waitingFor = memberIds(wait.waitingFor);
      if (!waitingFor.length) continue;
      snapshot.waitStates[id] = {
        waitingFor, waitTargets: memberIds(wait.waitTargets),
        waitMode: wait.waitMode === 'any' ? 'any' : 'all',
      };
    }
  }
  return snapshot;
}

/** Hydrate only the allowlisted runtime fields; never pass a raw LAN frame/state object through. */
export function hydrateRuntimeSnapshot(view: RunView, value: unknown) {
  const snapshot = parseRuntimeSnapshot(value);
  if (!snapshot.runId && snapshot.status === null && snapshot.members.length === 0) {
    if (!view.runId) view.status = 'idle';
    return;
  }
  // Legacy gateways keep creation order even when the event tail starts with a peer.
  // Don't override an explicit root spawn or promote a known child.
  const first = snapshot.members[0]?.id;
  const legacyRoot = !view.rootId && first && !view.members[first]?.parentId ? first : undefined;
  hydrateFromState(view, {
    ...(snapshot.runId ? { runId: snapshot.runId } : {}),
    rootId: snapshot.rootId ?? legacyRoot,
    status: snapshot.status,
    minions: snapshot.members,
    waitStates: snapshot.waitStates,
    askingActors: snapshot.askingActors,
    pendingMessages: snapshot.pendingMessages,
  });
}
