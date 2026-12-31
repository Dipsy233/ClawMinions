import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { frontendBuildCache, isCacheHit, writeCacheStamp } from '../package/build-cache.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** Desktop LAN and Android package the same mobile/dist, so they share one stamp. */
export function buildFrontend(app, { force = false } = {}) {
  const cwd = join(root, app);
  const output = join(cwd, 'dist');
  const { stamp, key } = frontendBuildCache(root, app);
  if (!force && isCacheHit(stamp, key(), [join(output, 'index.html')])) {
    process.stdout.write(`  [cache hit] ${app} frontend (dist/) unchanged, skipped.\n`);
    return output;
  }

  rmSync(stamp, { force: true });
  const options = { cwd, stdio: 'inherit', windowsHide: true };
  if (process.platform === 'win32') {
    execFileSync('cmd.exe', ['/d', '/s', '/c', 'npm.cmd', 'run', 'build'], options);
  } else {
    execFileSync('npm', ['run', 'build'], options);
  }
  writeCacheStamp(stamp, key(), { target: `${app}-frontend` });
  return output;
}
