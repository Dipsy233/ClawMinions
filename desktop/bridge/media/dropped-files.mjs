/** Native desktop file drops are workspace references, not image AttachmentRefs. */
import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isSafeRelativeWorkspacePath } from './attachments.mjs';

const UPLOAD_DIR = '.clawminions-uploads';
const MAX_FILE_BYTES = 16 * 1024 * 1024;
const preparing = new Map();

class DropError extends Error {}

async function prepareUploads(dir) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory() || relative(dir, await realpath(dir))) {
    throw new DropError('文件暂存目录不能是链接。');
  }
  const ignore = join(dir, '.gitignore');
  const info = await lstat(ignore).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info) {
    await writeFile(ignore, '*\n', { flag: 'wx', mode: 0o600 });
  } else if (!info.isFile() || info.nlink > 1 || info.size > 3 || !/^\*(?:\r?\n)?$/.test(await readFile(ignore, 'utf8'))) {
    throw new DropError('文件暂存目录中的 .gitignore 必须只包含 *，未覆盖原文件。');
  }
}

function uploadName(name) {
  const ext = extname(name);
  const safe = (part, limit) => Array.from(part.replace(/[^\p{L}\p{N}_.-]+/gu, '_')).slice(0, limit).join('');
  return `${randomUUID()}-${safe(basename(name, ext), 36)}${safe(ext, 16)}`;
}

async function copyIntoWorkspace(root, source, name, bytes) {
  const dir = join(root, UPLOAD_DIR);
  // Concurrent drops must not inspect a partially written .gitignore.
  if (!preparing.has(dir)) preparing.set(dir, prepareUploads(dir).finally(() => preparing.delete(dir)));
  await preparing.get(dir);

  const path = `${UPLOAD_DIR}/${uploadName(name)}`;
  const target = join(root, path);
  const output = await open(target, 'wx', 0o600);
  try {
    // The inclusive end probes one extra byte without following a growing file.
    const input = createReadStream(source, { end: bytes, flags: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
    await pipeline(input, output.createWriteStream());
    if (input.bytesRead !== bytes) throw new DropError('复制时文件大小已变化，请重新拖入。');
    return path;
  } catch (error) {
    await output.close().catch(() => {});
    await unlink(target).catch(() => {});
    throw error;
  }
}

export async function stageDroppedFile(workspace, input) {
  if (typeof input !== 'string' || !isAbsolute(input) || (sep === '\\' && !/^[a-z]:[\\/]/i.test(input))
    || /[\x00-\x1f\x7f\u2028\u2029]/.test(input) || input.split(/[\\/]/).some(p => p === '.' || p === '..')) {
    throw new DropError('请拖入本地文件。');
  }
  try {
    const root = await realpath(workspace);
    const source = await realpath(input);
    const local = relative(root, source);
    const inside = local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local);
    // Allow the workspace root itself to have an alias, but not linked files or subdirectories.
    const workspaceAlias = inside && relative(input, resolve(workspace, local)) === '';
    if (!workspaceAlias && relative(input, source)) {
      throw new DropError('不支持拖入链接或链接目录中的文件。');
    }
    const path = (inside ? local : source.slice(parse(source).root.length)).split(sep).join('/');
    if (!isSafeRelativeWorkspacePath(path) || /[:\\]/.test(path)
      || /(?:^|\/)(?:models|credentials?|secrets?)(?:\/|$)/i.test(path)
      || /(?:^|\/)(?:tokens?\.json|claw\.config\.local\.json|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?)$/i.test(path)) {
      throw new DropError('不能拖入私密文件、隐藏文件或保留目录中的文件。');
    }
    const info = await lstat(source);
    if (!info.isFile() || info.nlink > 1) throw new DropError('只能拖入普通文件，不支持目录或链接。');
    if (info.size > MAX_FILE_BYTES) throw new DropError('单个文件不能超过 16 MiB。');
    const name = basename(source);
    return {
      path: inside ? path : await copyIntoWorkspace(root, source, name, info.size),
      name,
      bytes: info.size,
    };
  } catch (error) {
    if (error instanceof DropError) throw error;
    // Filesystem errors may contain absolute local paths; never forward them over RPC.
    throw new DropError(error.code === 'ENOENT' ? '找不到拖入的文件。' : '无法添加文件，请检查文件和工作区的访问权限。');
  }
}
