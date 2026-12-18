import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'Android', 'Sdk') : join(homedir(), 'Android', 'Sdk'));
if (!existsSync(sdk)) throw new Error('Android SDK not found; set ANDROID_HOME to your installed SDK.');
const env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}
run('npm', ['run', 'build']);
run('npx', ['cap', 'sync', 'android']);
run(process.platform === 'win32' ? 'gradlew.bat' : './gradlew', ['assembleDebug', '--console=plain'], join(root, 'android'));
const output = join(root, 'artifacts');
mkdirSync(output, { recursive: true });
const apk = join(output, 'clawminions-debug.apk');
copyFileSync(join(root, 'android/app/build/outputs/apk/debug/app-debug.apk'), apk);
const hash = createHash('sha256').update(readFileSync(apk)).digest('hex');
writeFileSync(`${apk}.sha256`, `${hash}  clawminions-debug.apk\n`);
console.log(`Debug APK: ${apk}\nSHA-256: ${hash}`);
