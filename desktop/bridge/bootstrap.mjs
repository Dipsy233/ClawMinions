/** Keep SDK lookup identical for the desktop Host and workspace Workers. */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bridgeDir = dirname(fileURLToPath(import.meta.url));

function parseBridgeArgs(argv) {
  let workspace = process.cwd();
  let cliEntry = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--workspace' && argv[i + 1]) {
      workspace = resolve(argv[++i]);
    } else if (arg.startsWith('--workspace=')) {
      workspace = resolve(arg.slice('--workspace='.length));
    } else if (arg === '--cli-entry' && argv[i + 1]) {
      cliEntry = resolve(argv[++i]);
    } else if (arg.startsWith('--cli-entry=')) {
      cliEntry = resolve(arg.slice('--cli-entry='.length));
    }
  }
  return { workspace, cliEntry };
}

async function loadSdk(cliEntry) {
  if (cliEntry) {
    if (!existsSync(cliEntry)) {
      throw new Error(`ClawMinions SDK entry not found: ${cliEntry}`);
    }
    return await import(pathToFileURL(cliEntry).href);
  }
  const candidates = [
    process.env.CLAW_CLI_ENTRY,
    process.env.CLAWMINIONS_SDK_PATH,
    resolve(bridgeDir, '../clawminions-sdk.mjs'),
    resolve(bridgeDir, '../src-tauri/resources/clawminions-sdk.mjs'),
    resolve(bridgeDir, '../../dist/index.js'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  throw new Error(
    `ClawMinions SDK not found. Checked: ${candidates.join(', ')}. Run "npm run build" first.`,
  );
}

export async function loadBridgeContext(argv = process.argv.slice(2)) {
  const { workspace, cliEntry } = parseBridgeArgs(argv);
  const claw = await loadSdk(cliEntry);
  if (typeof claw.openBackend !== 'function') {
    throw new Error('ClawMinions SDK must export openBackend; CLI-only entries are not supported.');
  }
  return { workspace, cliEntry, claw };
}
