import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Resolve the entry file and optional package name for a plugin directory (`package.json` or `index.*` / `plugin.*`). */
export async function resolvePluginDirectoryEntry(dir: string): Promise<{ name?: string; entry?: string }> {
  let pkgJson: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(await readFile(resolve(dir, 'package.json'), 'utf8'));
    if (isRecord(parsed)) pkgJson = parsed;
  } catch { /* optional package.json */ }
  const declaredName = typeof pkgJson?.name === 'string' && pkgJson.name.trim() ? pkgJson.name.trim() : undefined;
  const clawBlock = isRecord(pkgJson?.clawminions) ? pkgJson.clawminions : undefined;
  const relCandidates: string[] = [];
  if (typeof clawBlock?.plugin === 'string' && clawBlock.plugin.trim()) relCandidates.push(clawBlock.plugin.trim());
  if (typeof pkgJson?.main === 'string' && pkgJson.main.trim()) relCandidates.push(pkgJson.main.trim());
  relCandidates.push(
    'index.mjs', 'index.js', 'index.cjs', 'index.ts',
    'plugin.mjs', 'plugin.js', 'plugin.cjs', 'plugin.ts',
  );
  for (const rel of relCandidates) {
    const candidate = resolve(dir, rel);
    const st = await stat(candidate).catch(() => undefined);
    if (st?.isFile()) return { name: declaredName, entry: candidate };
  }
  return { name: declaredName };
}

