import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loadClawEnvironment } from '../../cli/home.js';
import { parseJsonc } from '../../cli/config.js';
import type { Prices, RawEvent } from '../adapter/raw-event.js';
import type { RunSource } from './types.js';

export class TelemetrySource implements RunSource {
  readonly label: string;
  readonly workspace: string;
  readonly runDir: string;
  readonly prices: Prices;
  readonly hosted = false;
  private offset = 0;
  private buffer = '';
  private readonly decoder = new StringDecoder('utf8');
  private stateMtime = 0;
  private timer?: NodeJS.Timeout;

  constructor(
    runDir: string,
    workspace: string,
    prices: Prices = {},
    private readonly pollMs = 200,
  ) {
    this.runDir = runDir;
    this.workspace = workspace;
    this.label = runDir;
    this.prices = prices;
  }

  async start(onEvent: (e: RawEvent) => void, onState?: (state: unknown) => void): Promise<void> {
    const tick = async () => {
      await this.readEvents(onEvent);
      if (onState) await this.readState(onState);
    };
    await tick();
    this.timer = setInterval(() => { void tick().catch(() => undefined); }, this.pollMs);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  private async readEvents(onEvent: (e: RawEvent) => void): Promise<void> {
    const file = join(this.runDir, 'events.jsonl');
    const info = await stat(file).catch(() => undefined);
    if (!info || info.size <= this.offset) return;
    const handle = await open(file, 'r');
    try {
      const length = info.size - this.offset;
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, this.offset);
      this.offset = info.size;
      this.buffer += this.decoder.write(chunk);
    } finally {
      await handle.close();
    }
    const lines = this.buffer.split('\n');
    this.buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      try { onEvent(JSON.parse(line) as RawEvent); } catch { /* skip partial line */ }
    }
  }

  private async readState(onState: (state: unknown) => void): Promise<void> {
    const file = join(this.runDir, 'state.json');
    const info = await stat(file).catch(() => undefined);
    if (!info || info.mtimeMs === this.stateMtime) return;
    this.stateMtime = info.mtimeMs;
    try { onState(JSON.parse(await readFile(file, 'utf8'))); } catch { /* mid-rename */ }
  }
}

export async function resolveWatchRunDir(arg: string | undefined, workspace: string): Promise<string> {
  if (arg && arg !== 'latest') {
    const abs = resolve(arg);
    if (await stat(join(abs, 'events.jsonl')).catch(() => undefined)) return abs;
    if (await stat(join(abs, '.claw', 'events.jsonl')).catch(() => undefined)) return join(abs, '.claw');
    try {
      const latest = JSON.parse(await readFile(join(abs, '.claw', 'latest.json'), 'utf8')) as { directory: string };
      return resolve(latest.directory);
    } catch {
      return abs;
    }
  }
  const latestPath = join(workspace, '.claw', 'latest.json');
  try {
    const latest = JSON.parse(await readFile(latestPath, 'utf8')) as { directory: string };
    return resolve(latest.directory);
  } catch {
    return join(workspace, '.claw');
  }
}

export async function loadOptionalPrices(workspace: string): Promise<Prices> {
  try {
    const env = await loadClawEnvironment({ workspace, scaffold: false });
    const merged: Prices = {};
    for (const profile of env.profiles) {
      if (profile.id === env.activeProfile?.id) continue;
      Object.assign(merged, profile.models);
    }
    if (env.activeProfile) {
      Object.assign(merged, env.activeProfile.models);
    }
    if (Object.keys(merged).length > 0) return merged;
  } catch { /* fallback to local config file */ }
  try {
    const raw = parseJsonc(await readFile(join(workspace, 'claw.config.local.json'), 'utf8')) as { models?: Prices };
    if (raw?.models && typeof raw.models === 'object') return raw.models;
  } catch { /* unconfigured */ }
  return {};
}
