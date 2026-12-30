import { execFile, type ChildProcess } from 'node:child_process';

/** POSIX callers must spawn a detached process group. On Windows let taskkill
 * enumerate descendants before terminating their parent, and await its exit. */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  if (!child.pid) return;
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
    return;
  }
  const pid = String(child.pid);
  await new Promise<void>(resolve => {
    execFile('taskkill.exe', ['/PID', pid, '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
      if (error && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      resolve();
    });
  });
}
