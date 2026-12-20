import { build as esbuild } from 'esbuild';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
const require = createRequire(new URL('../../../package.json', import.meta.url));
/** Match Vite's React dedupe when bundling shared web components for SSR tests. */
export function build(options) {
  return esbuild({ ...options, alias: {
    ...(!options.external?.includes('react') ? { react: dirname(require.resolve('react/package.json')) } : {}),
    ...(!options.external?.includes('react-dom') ? { 'react-dom': dirname(require.resolve('react-dom/package.json')) } : {}),
    ...options.alias,
  } });
}
