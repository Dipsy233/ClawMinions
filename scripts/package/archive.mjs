import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Windows ZIPs contain the files directly; tarballs include their staging folder. */
export function createReleaseArchive(stageDir, archivePath) {
  rmSync(archivePath, { force: true });
  if (process.platform !== 'win32') {
    execFileSync('tar', ['-czf', archivePath, '-C', dirname(stageDir), basename(stageDir)], { stdio: 'inherit' });
    return;
  }

  // Git Bash puts GNU tar (no ZIP support) ahead of Windows' libarchive tar.
  const tar = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar.exe';
  try {
    execFileSync(tar, ['-a', '-cf', archivePath, '-C', stageDir, '.'], { windowsHide: true });
  } catch {
    execFileSync('powershell', [
      '-NoProfile', '-Command',
      'Compress-Archive -Path (Join-Path $env:STAGE_DIR *) -DestinationPath $env:ARCHIVE_PATH -Force -ErrorAction Stop',
    ], { windowsHide: true, stdio: 'inherit', env: { ...process.env, STAGE_DIR: stageDir, ARCHIVE_PATH: archivePath } });
  }
}
