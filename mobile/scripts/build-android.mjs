import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeInputsHash, isCacheHit, writeCacheStamp } from '../../scripts/package/build-cache.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = resolve(root, '..');
const cacheDir = join(repoRoot, '.clawminions-cache');
const args = process.argv.slice(2);
const forceBuild = args.includes('--force');
const isRelease = args.includes('--release');

const rootPkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
const version = rootPkg.version || '0.1.0';

const sdk = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'Android', 'Sdk') : join(homedir(), 'Android', 'Sdk'));
if (!existsSync(sdk)) throw new Error('Android SDK not found; set ANDROID_HOME to your installed SDK.');
const env = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };

function run(command, cmdArgs, cwd = root) {
  const result = spawnSync(command, cmdArgs, { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status || 1);
}

// 0. Ensure mobile dependencies are installed
if (!existsSync(join(root, 'node_modules'))) {
  run('npm', ['install']);
}

// 1. Build mobile web frontend (cached)
const feStamp = join(cacheDir, 'mobile-frontend.json');
const feHash = computeInputsHash(repoRoot, [
  'mobile/src',
  'mobile/public',
  'mobile/index.html',
  'mobile/package.json',
  'mobile/vite.config.ts',
  'mobile/tsconfig.json',
  'mobile/package-lock.json',
  'src/shared/web',
  'src/shared/view',
  'src/tui',
  'desktop/src/lib',
]);
if (!forceBuild && isCacheHit(feStamp, feHash, [join(root, 'dist', 'index.html')])) {
  process.stdout.write('  [cache hit] mobile frontend (dist/) unchanged, skipped.\n');
} else {
  run('npm', ['run', 'build']);
  writeCacheStamp(feStamp, feHash, { target: 'mobile-frontend' });
}

// 2. Capacitor sync (cached)
const syncStamp = join(cacheDir, 'mobile-cap-sync.json');
const syncHash = computeInputsHash(repoRoot, [
  'mobile/dist',
  'mobile/capacitor.config.ts',
  'mobile/package.json',
]);
const syncedIndex = join(root, 'android', 'app', 'src', 'main', 'assets', 'public', 'index.html');
if (!forceBuild && isCacheHit(syncStamp, syncHash, [syncedIndex])) {
  process.stdout.write('  [cache hit] cap sync android unchanged, skipped.\n');
} else {
  run('npx', ['cap', 'sync', 'android']);
  writeCacheStamp(syncStamp, syncHash, { target: 'mobile-cap-sync' });
}

// 3. Gradle APK build (cached)
const variant = isRelease ? 'release' : 'debug';
const gradleTask = isRelease ? 'assembleRelease' : 'assembleDebug';
const apkFileName = `clawminions-${variant}.apk`;
const output = join(root, 'artifacts');
const apk = join(output, apkFileName);
const releaseDir = join(repoRoot, 'release');
const releaseApk = join(releaseDir, `clawminions-v${version}-android-${variant}.apk`);

const androidStamp = join(cacheDir, `mobile-android-${variant}.json`);
const androidHash = computeInputsHash(
  repoRoot,
  ['mobile/android', 'mobile/dist', 'mobile/scripts/build-android.mjs'],
  [variant, version],
  { ignoreDirs: ['build', '.gradle'] },
);

if (!isRelease && !forceBuild && isCacheHit(androidStamp, androidHash, [apk, `${apk}.sha256`, releaseApk, `${releaseApk}.sha256`])) {
  process.stdout.write(`  [cache hit] Android ${variant} APK unchanged, skipped.\n`);
  console.log(`APK: ${apk}\nRelease: ${releaseApk}`);
  process.exit(0);
}

run(
  process.platform === 'win32' ? 'gradlew.bat' : './gradlew',
  [gradleTask, '--console=plain', '--build-cache', '--parallel'],
  join(root, 'android'),
);

const gradleOutApk = isRelease
  ? join(root, 'android', 'app', 'build', 'outputs', 'apk', 'release', 'app-release-unsigned.apk')
  : join(root, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
const actualGradleApk = existsSync(gradleOutApk)
  ? gradleOutApk
  : join(root, 'android', 'app', 'build', 'outputs', 'apk', variant, `app-${variant}.apk`);

mkdirSync(output, { recursive: true });
if (isRelease) {
  const signingDir = process.env.ANDROID_SIGNING_DIR || join(homedir(), '.android', 'clawminions');
  const signer = join(sdk, 'build-tools', '35.0.0', 'lib', 'apksigner.jar');
  const password = `file:${join(signingDir, 'password.txt')}`;
  function sign(...params) {
    const result = spawnSync('java', ['-jar', signer, ...params], { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Android release signing or verification failed');
  }
  sign('sign', '--ks', join(signingDir, 'release.jks'), '--ks-key-alias', 'clawminions',
    '--ks-pass', password, '--v4-signing-enabled', 'false', '--out', apk, gradleOutApk);
  sign('verify', '--print-certs', apk);
} else {
  copyFileSync(actualGradleApk, apk);
}
const hash = createHash('sha256').update(readFileSync(apk)).digest('hex');
writeFileSync(`${apk}.sha256`, `${hash}  ${apkFileName}\n`);

mkdirSync(releaseDir, { recursive: true });
copyFileSync(apk, releaseApk);
writeFileSync(`${releaseApk}.sha256`, `${hash}  clawminions-v${version}-android-${variant}.apk\n`);

writeCacheStamp(androidStamp, androidHash, { target: `mobile-android-${variant}`, version });

console.log(`${isRelease ? 'Release' : 'Debug'} APK: ${apk}\nRelease APK: ${releaseApk}\nSHA-256: ${hash}`);
