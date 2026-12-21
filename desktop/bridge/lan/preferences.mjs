import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { dirname } from 'node:path';

// A saved address must never widen the listener on a different network.
export const isLanHost = host => isIPv4(host) && host !== '0.0.0.0';

export function readLanPreferences(path, maxClients) {
  const empty = { enabled: false, endpoints: [], clients: new Map() };
  if (!path) return empty;
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof data?.enabled !== 'boolean' || !Array.isArray(data.endpoints)) throw new Error();
    const clients = new Map();
    for (const device of data.clients ?? []) {
      if (clients.size >= maxClients) break;
      if (typeof device?.digest !== 'string' || !/^[a-f0-9]{64}$/.test(device.digest)
          || typeof device.id !== 'string' || !/^[a-f0-9]{24}$/.test(device.id)
          || typeof device.name !== 'string' || !Number.isSafeInteger(device.pairedAt)
          || (device.expiresAt !== null && (!Number.isSafeInteger(device.expiresAt) || device.expiresAt <= Date.now()))) continue;
      clients.set(device.digest, {
        id: device.id, name: device.name.slice(0, 80), pairedAt: device.pairedAt,
        expiresAt: device.expiresAt, requests: new Map(),
      });
    }
    const endpoints = data.endpoints.filter(item => isLanHost(item?.host)
      && Number.isInteger(item.port) && item.port > 0 && item.port <= 65535)
      .map(({ host, port }) => ({ host, port }));
    // Legacy defaults listened on all interfaces. Never silently opt back in.
    if (endpoints.length !== data.endpoints.length || (data.enabled && !endpoints.length)) {
      return { enabled: false, endpoints, clients, error: '原连接入口无效或使用了全部网卡，请选择具体 IP 地址后重新开启。' };
    }
    return { enabled: data.enabled, endpoints, clients };
  } catch (error) {
    if (error.code === 'ENOENT') return empty;
    return { ...empty, error: '无法读取手机连接设置，局域网访问未开启。请检查配置文件后重试。' };
  }
}

// A small, infrequently written record. Complete each change before returning
// a token or acknowledging a desktop action; never persist SSE/RPC state or codes.
export function writeLanPreferences(path, enabled, endpoints, clients) {
  if (!path) return;
  const data = {
    enabled,
    endpoints: endpoints.map(({ host, port }) => ({ host, port })),
    clients: Array.from(clients, ([digest, { id, name, pairedAt, expiresAt }]) => ({ digest, id, name, pairedAt, expiresAt })),
  };
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } catch {
    try { rmSync(temp, { force: true }); } catch { /* preserve the original failure */ }
    throw Object.assign(new Error('手机连接设置未保存，请检查电脑端目录写入权限。'), { code: 'LAN_SAVE_FAILED', status: 500 });
  }
}
