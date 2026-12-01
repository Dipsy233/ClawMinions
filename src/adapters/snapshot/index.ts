import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, opendir, readFile, readlink, realpath, rmdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SnapshotAdapter } from '../../core/types/index.js';

interface Entry { path: string; kind: 'file' | 'symlink' | 'directory'; mode: number; backup?: string; target?: string; hash?: string }
interface Manifest { version: 1; id: string; label?: string; kind: 'git-shadow' | 'backup'; tree?: string; entries: Entry[] }
const excludedDirectories = new Set(['.git', '.claw', 'node_modules', 'dist', 'build', 'coverage', '.next', '.venv', 'venv', '__pycache__']);
const idPattern = /^snapshot-[a-f0-9-]+$/;
function excluded(name: string): boolean {
  const comparable = process.platform === 'win32' ? name.toLowerCase() : name;
  return excludedDirectories.has(comparable) || (comparable.startsWith('.env') && comparable !== '.env.example') || /\.(pem|key|log|tsbuildinfo)$/.test(comparable) || comparable === 'claw.config.local.json';
}
function safeRelative(name: string): string {
  const parts = name.split('/');
  if (!name || name.includes('\\') || (process.platform === 'win32' && /[:]/.test(name)) || path.posix.isAbsolute(name) || parts.some(part => !part || part === '..' || part === '.' || excluded(part))) throw new Error(`Unsafe snapshot path: ${name}`);
  return name;
}
async function hashFile(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
async function walk(root: string): Promise<Entry[]> {
  const entries: Entry[] = [];
  const visit = async (dir: string, prefix: string): Promise<void> => {
    for await (const item of await opendir(dir)) {
      if (excluded(item.name)) continue;
      const relative = prefix + item.name;
      safeRelative(relative);
      const full = path.join(dir, item.name);
      const info = await lstat(full);
      if (info.isSymbolicLink()) entries.push({ path: relative, kind: 'symlink', mode: info.mode, target: await readlink(full) });
      else if (info.isDirectory()) { entries.push({ path: relative, kind: 'directory', mode: info.mode }); await visit(full, `${relative}/`); }
      else if (info.isFile()) entries.push({ path: relative, kind: 'file', mode: info.mode });
    }
  };
  await visit(root, '');
  return entries.sort((a, b) => a.path.localeCompare(b.path));
}

/** Uses only a private index. No checkout/reset/add/commit touches the real index. */
async function git(workspace: string, args: string[], index?: string, input?: Buffer | string): Promise<string> {
  return new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
    // Ignore inherited Git routing overrides: the supplied workspace owns this adapter.
    for (const key of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
    if (index) env.GIT_INDEX_FILE = index;
    const child = spawn('git', args, { cwd: workspace, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let error = ''; let failed = false;
    const timer = setTimeout(() => { failed = true; child.kill('SIGKILL'); reject(new Error('Git snapshot operation timed out')); }, 30000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { if (out.length + chunk.length > 1024 * 1024) { failed = true; child.kill(); reject(new Error('Unexpectedly large Git response')); } else out += chunk; });
    child.stderr.on('data', (chunk: string) => { error = (error + chunk).slice(-8192); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => { clearTimeout(timer); if (!failed) code === 0 ? resolve(out.trim()) : reject(new Error(`git ${args[0]} failed: ${error.trim()}`)); });
    child.stdin.on('error', () => { /* exit handler reports Git errors */ });
    child.stdin.end(input);
  });
}

/** Local path checks are accident prevention, not isolation from a hostile host process. */
class LocalSnapshot implements SnapshotAdapter {
  private serial: Promise<unknown> = Promise.resolve();
  constructor(private readonly workspace: string) {}
  private exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.serial.then(operation);
    this.serial = result.catch(() => {});
    return result;
  }
  private async root(): Promise<string> { return realpath(this.workspace); }
  private async storage(root: string): Promise<string> {
    // Do not allow runtime storage to be redirected through a symlink/junction.
    for (const relative of ['.claw', '.claw/snapshots']) {
      const full = path.join(root, relative);
      try { if (!(await lstat(full)).isDirectory() || (await lstat(full)).isSymbolicLink()) throw new Error('Snapshot storage must be a real directory'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await mkdir(full); }
    }
    return path.join(root, '.claw', 'snapshots');
  }
  private async load(id: string): Promise<{ root: string; directory: string; manifest: Manifest }> {
    if (!idPattern.test(id)) throw new Error('Invalid snapshot ID');
    const root = await this.root();
    const directory = path.join(await this.storage(root), id);
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Snapshot must be a real directory');
    const manifestFile = path.join(directory, 'manifest.json');
    const manifestInfo = await lstat(manifestFile);
    if (!manifestInfo.isFile() || manifestInfo.isSymbolicLink() || manifestInfo.size > 16 * 1024 * 1024) throw new Error('Invalid snapshot manifest file');
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8')) as Manifest;
    if (manifest.version !== 1 || manifest.id !== id || !Array.isArray(manifest.entries)) throw new Error('Invalid snapshot manifest');
    const byPath = new Map<string, Entry>();
    for (const entry of manifest.entries) {
      safeRelative(entry.path);
      if (!['file', 'directory', 'symlink'].includes(entry.kind) || !Number.isSafeInteger(entry.mode) || (entry.kind === 'file' && (!entry.backup || !/^file-\d+$/.test(entry.backup) || typeof entry.hash !== 'string')) || (entry.kind === 'symlink' && typeof entry.target !== 'string')) throw new Error('Invalid snapshot entry');
      const key = process.platform === 'win32' ? entry.path.toLowerCase() : entry.path;
      if (byPath.has(key)) throw new Error('Duplicate snapshot path');
      byPath.set(key, entry);
    }
    for (const key of byPath.keys()) {
      for (let parent = path.posix.dirname(key); parent !== '.'; parent = path.posix.dirname(parent)) {
        if (byPath.get(parent)?.kind !== 'directory') throw new Error('Snapshot parent must be a captured directory, never a symlink');
      }
    }
    return { root, directory, manifest };
  }
  capture(label?: string): Promise<string> { return this.exclusive(async () => {
    const root = await this.root();
    const storage = await this.storage(root);
    const id = `snapshot-${randomUUID()}`;
    const directory = path.join(storage, id);
    await mkdir(directory);
    try {
      const entries = await walk(root);
      for (const [i, entry] of entries.entries()) {
        if (entry.kind !== 'file') continue;
        entry.backup = `file-${i}`;
        const dest = path.join(directory, entry.backup);
        await copyFile(path.join(root, entry.path), dest);
        entry.hash = await hashFile(dest);
      }
      let isGit = false;
      try { isGit = path.resolve(await git(root, ['rev-parse', '--show-toplevel'])) === root; } catch { /* non-Git directory: use local backup */ }
      const manifest: Manifest = { version: 1, id, ...(label === undefined ? {} : { label }), kind: isGit ? 'git-shadow' : 'backup', entries };
      if (isGit) {
        const index = path.join(directory, 'index');
        await git(root, ['read-tree', '--empty'], index);
        for (const entry of entries) {
          if (entry.kind === 'directory') continue;
          const hash = entry.kind === 'symlink'
            ? await git(root, ['hash-object', '-w', '--stdin'], index, entry.target!)
            : await git(root, ['hash-object', '-w', '--', path.join(directory, entry.backup!)], index);
          const mode = entry.kind === 'symlink' ? '120000' : entry.mode & 0o111 ? '100755' : '100644';
          await git(root, ['update-index', '-z', '--index-info'], index, `${mode} ${hash}\t${entry.path}\0`);
        }
        manifest.tree = await git(root, ['write-tree'], index);
        await rm(index, { force: true });
      }
      await writeFile(path.join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2));
      return id;
    } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  }); }
  restore(id: string): Promise<void> { return this.exclusive(async () => {
    const { root, directory, manifest } = await this.load(id);
    // Verify backups before touching workspace. Never follow a backup symlink.
    for (const entry of manifest.entries) {
      if (entry.kind === 'file') {
        const backup = path.join(directory, entry.backup!);
        const info = await lstat(backup);
        if (!info.isFile() || info.isSymbolicLink() || await hashFile(backup) !== entry.hash) throw new Error(`Snapshot backup is corrupt: ${entry.path}`);
      }
    }
    const desired = new Map(manifest.entries.map(entry => [entry.path, entry]));
    const current = await walk(root);
    // Deleting files added since capture is intentional; ignored runtime/secrets survive.
    for (const entry of current.filter(entry => entry.kind !== 'directory')) {
      const want = desired.get(entry.path);
      if (!want || want.kind !== entry.kind || entry.kind === 'symlink') await rm(path.join(root, entry.path), { force: true });
    }
    for (const entry of current.filter(entry => entry.kind === 'directory').sort((a, b) => b.path.length - a.path.length)) {
      if (desired.get(entry.path)?.kind === 'directory') continue;
      try { await rmdir(path.join(root, entry.path)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || desired.has(entry.path)) throw error; }
    }
    for (const entry of manifest.entries.filter(entry => entry.kind === 'directory').sort((a, b) => a.path.length - b.path.length)) await mkdir(path.join(root, entry.path), { recursive: true });
    for (const entry of manifest.entries.filter(entry => entry.kind !== 'directory')) {
      const full = path.join(root, entry.path);
      await mkdir(path.dirname(full), { recursive: true });
      if (entry.kind === 'symlink') await symlink(entry.target!, full);
      else { await copyFile(path.join(directory, entry.backup!), full); if (process.platform !== 'win32') await chmod(full, entry.mode & 0o777); }
    }
  }); }
  diff(id: string): Promise<string> { return this.exclusive(async () => {
    const { root, manifest } = await this.load(id);
    const old = new Map(manifest.entries.map(entry => [entry.path, entry]));
    let head = ''; let tail = ''; let totalChars = 0;
    const add = (line: string): void => {
      let text = `${line}\n`;
      totalChars += text.length;
      const need = 7000 - head.length;
      if (need > 0) { head += text.slice(0, need); text = text.slice(need); }
      tail = (tail + text).slice(-7000);
    };
    for (const entry of await walk(root)) {
      const before = old.get(entry.path);
      old.delete(entry.path);
      if (!before) add(`A ${entry.path}`);
      else if (before.kind !== entry.kind || (entry.kind === 'file' && (before.hash !== await hashFile(path.join(root, entry.path)) || (before.mode & 0o111) !== (entry.mode & 0o111))) || (entry.kind === 'symlink' && before.target !== entry.target)) add(`M ${entry.path}`);
    }
    for (const entry of old.values()) add(`D ${entry.path}`);
    return totalChars === 0 ? 'No workspace changes.' : totalChars <= 14000 ? head + tail : `${head}\n[... ${totalChars - 14000} characters omitted ...]\n${tail}\n[Diff truncated. Inspect narrower workspace paths.]`;
  }); }
}

class NoopSnapshot implements SnapshotAdapter {
  private readonly ids = new Set<string>();
  async capture(): Promise<string> { const id = `noop-${randomUUID()}`; this.ids.add(id); return id; }
  async restore(id: string): Promise<void> { if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); }
  async diff(id: string): Promise<string> { if (!this.ids.has(id)) throw new Error('Unknown noop snapshot'); return 'Noop snapshot: workspace changes are not captured or restored.'; }
}

/** Git shadow trees + exact local backup; non-Git directories transparently use backup. */
export function createSnapshotAdapter(workspace: string, mode: 'noop' | 'git-shadow'): SnapshotAdapter {
  if (mode === 'noop') return new NoopSnapshot();
  if (mode !== 'git-shadow') throw new Error(`Unknown snapshot mode: ${String(mode)}`);
  return new LocalSnapshot(workspace);
}
