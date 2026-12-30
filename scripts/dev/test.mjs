// A blocked worker cannot service node:test's own timeout. Keep the hard
// deadline outside the runner and kill its tree, not just the test coordinator.
import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { killProcessTree } from '../../src/platform/index.ts';

// npm's POSIX shell expands ** one level deep; enumerate suites in Node instead.
const args = process.argv.slice(2);
const options = args.filter(arg => arg.startsWith('-'));
const paths = args.filter(arg => !arg.startsWith('-'));
if (!paths.length) paths.push('tests');
const files = paths.flatMap(path => {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return [path];
  const tests = readdirSync(path, { recursive: true })
    .filter(file => /\.test\.(ts|mjs)$/.test(file))
    .map(file => join(path, file));
  if (!tests.length) throw new Error(`No tests found in ${path}`);
  return tests.sort();
});

// Workers can themselves launch compilers, CLI instances and HTTP fixtures.
const concurrency = Math.min(12, Math.max(1, Math.floor(availableParallelism() / 2)));
const child = spawn(process.execPath, [
  '--import', 'tsx', '--test', `--test-concurrency=${concurrency}`, '--test-timeout=30000', ...options, ...files,
], {
  stdio: 'inherit',
  detached: process.platform !== 'win32',
  env: {
    ...process.env,
    TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH
      ?? fileURLToPath(new URL('../../tests/tsconfig.json', import.meta.url)),
  },
});
let stopping;
function stop(code, reason) {
  if (stopping) return;
  console.error(`Stopping test process tree: ${reason}`);
  process.exitCode = code;
  stopping = killProcessTree(child);
}
const deadline = setTimeout(() => stop(124, 'suite exceeded 90 seconds'), 90_000);
process.once('SIGINT', () => stop(130, 'SIGINT'));
process.once('SIGTERM', () => stop(143, 'SIGTERM'));
child.once('close', code => {
  clearTimeout(deadline);
  if (!stopping) process.exitCode = code ?? 1;
});
