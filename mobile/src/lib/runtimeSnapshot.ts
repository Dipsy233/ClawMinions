import { hydrateFromState, type RunView } from '@claw-view';

export interface RuntimeSnapshot {
  runId: string;
  status: string | null;
  members: Array<{ id: string; name: string | null; status: string | null }>;
}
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
    return { id: member.id, name: member.name, status: member.status };
  });
  return { runId: input.runId, status: input.status, members };
}

/** Hydrate only the allowlisted runtime fields; never pass a raw LAN frame/state object through. */
export function hydrateRuntimeSnapshot(view: RunView, value: unknown) {
  const snapshot = parseRuntimeSnapshot(value);
  if (!snapshot.runId && snapshot.status === null && snapshot.members.length === 0) {
    if (!view.runId) view.status = 'idle';
    return;
  }
  hydrateFromState(view, {
    ...(snapshot.runId ? { runId: snapshot.runId } : {}),
    status: snapshot.status,
    minions: snapshot.members.map(({ id, name, status }) => ({ id, name, status })),
  });
}
