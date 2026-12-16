import { open, readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { loadClawEnvironment } from '../../config/environment.js';
import { parseJsonc } from '../../config/schema.js';
import { resolveLatestRunDir } from '../../shared/run-locator.js';
import { legacyWorkspaceStateDir, workspaceStateDir } from '../../shared/workspace-paths.js';
import type { Prices, RawEvent } from '../../shared/view/raw-event.js';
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
  private generation = 0;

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
    this.stop();
    const generation = this.generation;
    const tick = async () => {
      await this.readEvents(onEvent, generation);
      if (onState && generation === this.generation) await this.readState(onState, generation);
    };
    // Schedule only after the preceding read finishes, even on slow disks.
    const schedule = () => {
      if (generation !== this.generation) return;
      this.timer = setTimeout(() => { void tick().then(schedule, schedule); }, this.pollMs);
    };
    await tick();
    schedule();
  }

  stop(): void {
    this.generation++;
    clearTimeout(this.timer);
  }

  private async readEvents(onEvent: (e: RawEvent) => void, generation: number): Promise<void> {
    const file = join(this.runDir, 'events.jsonl');
    const info = await stat(file).catch(() => undefined);
    if (!info || generation !== this.generation) return;
    if (info.size < this.offset) {
      this.offset = 0;
      this.buffer = '';
      this.decoder.end();
    }
    if (info.size === this.offset) return;
    const handle = await open(file, 'r');
    try {
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, info.size - this.offset));
      while (this.offset < info.size && generation === this.generation) {
        const length = Math.min(chunk.length, info.size - this.offset);
        const { bytesRead } = await handle.read(chunk, 0, length, this.offset);
        if (!bytesRead || generation !== this.generation) break;
        this.offset += bytesRead;
        const lines = this.decoder.write(chunk.subarray(0, bytesRead)).split('\n');
        lines[0] = this.buffer + lines[0]!;
        this.buffer = lines.pop()!;
        for (const line of lines) {
          if (generation !== this.generation) return;
          if (!line.trim()) continue;
          try { onEvent(JSON.parse(line) as RawEvent); } catch { /* skip malformed line */ }
        }
      }
    } finally {
      await handle.close();
    }
  }

  private async readState(onState: (state: unknown) => void, generation: number): Promise<void> {
    const file = join(this.runDir, 'state.json');
    const info = await stat(file).catch(() => undefined);
    if (!info || info.mtimeMs === this.stateMtime) return;
    try {
      const state = JSON.parse(await readFile(file, 'utf8'));
      if (generation !== this.generation) return;
      onState(state);
      this.stateMtime = info.mtimeMs;
    } catch { /* retry incomplete snapshots on the next poll */ }
  }
}

export async function resolveWatchRunDir(arg: string | undefined, workspace: string): Promise<string> {
  if (arg && arg !== 'latest') {
    const abs = resolve(arg);
    if (await stat(join(abs, 'events.jsonl')).catch(() => undefined)) return abs;
    for (const dir of [workspaceStateDir(abs), legacyWorkspaceStateDir(abs)]) {
      if (await stat(join(dir, 'events.jsonl')).catch(() => undefined)) return dir;
      try {
        const latest = JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')) as { directory?: string };
        if (latest.directory) return resolve(latest.directory);
      } catch { /* try next layout */ }
    }
    return abs;
  }
  try {
    return await resolveLatestRunDir(workspace);
  } catch {
    return join(workspaceStateDir(workspace));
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
