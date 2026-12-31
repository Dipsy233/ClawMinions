/** Workspace-local model profile files. Routing, activation and update frames belong to the RPC layer. */
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sameWorkspace } from '../files/workspace-files.mjs';
import { sanitizeProfileId } from './remote-models.mjs';

export function createModelProfileStore({ bridge, claw }) {
  function directories() {
    const globalDir = typeof claw.getGlobalClawDir === 'function' ? claw.getGlobalClawDir() : resolve('.clawminions');
    const projectDir = typeof claw.getProjectClawDir === 'function'
      ? claw.getProjectClawDir(bridge.workspace)
      : join(bridge.workspace, '.clawminions');
    return { globalDir, projectDir };
  }

  async function readDocument(filePath) {
    if (typeof claw.readModelProfileRaw === 'function') return claw.readModelProfileRaw(filePath);
    const text = await readFile(filePath, 'utf8');
    return typeof claw.parseJsonc === 'function' ? claw.parseJsonc(text) : JSON.parse(text);
  }

  async function find(params) {
    const id = String(params.id ?? '').trim();
    const profiles = bridge.listModelProfiles?.() ?? [];
    const effective = profiles.find(p => p.id === id);
    if (effective && (!params.scope || params.scope === effective.source)) return effective;
    // A project profile with the same ID can hide the requested global profile.
    if (params.scope === 'global' && claw.discoverModelProfiles) {
      const { globalDir } = directories();
      const { profiles: global } = await claw.discoverModelProfiles({ globalDir });
      const hidden = global.find(p => p.id === id);
      if (hidden) return { ...hidden, active: false };
    }
    throw new Error(`未找到配置 "${id}"`);
  }

  async function read(params) {
    const { id, source, filePath, active } = await find(params);
    return { id, source, filePath, active, raw: await readDocument(filePath) };
  }

  async function remove(params) {
    const { id, source, filePath } = await find(params);
    if (source === 'config') throw new Error('无法删除通过 --config 指定的单文件配置');
    if (typeof claw.deleteModelProfileFile === 'function' && (source === 'global' || source === 'project')) {
      await claw.deleteModelProfileFile({ ...directories(), scope: source, id });
    } else {
      await unlink(filePath);
    }
  }

  async function save(params) {
    const scope = params.scope === 'project' ? 'project' : 'global';
    const raw = params.profile;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('模型配置内容无效');
    const previousId = typeof params.previousId === 'string' ? params.previousId.trim() : '';
    const previousScope = params.previousScope ?? scope;
    if (previousScope !== 'global' && previousScope !== 'project') throw new Error('Invalid previous scope');
    const keepExistingApiKey = params.keepExistingApiKey === true;
    const overwrite = params.overwrite === true || (scope === previousScope && (
      previousId ? previousId === params.id : keepExistingApiKey
    ));
    const options = { ...directories(), scope, id: String(params.id ?? ''), raw, keepExistingApiKey, overwrite, previousId, previousScope };
    const { id, filePath } = typeof claw.saveModelProfileFile === 'function'
      ? await claw.saveModelProfileFile(options)
      : await saveLegacy(options, claw, readDocument);
    return { id, filePath, scope };
  }

  return { read, save, remove };
}

// Compatibility for SDK entries without the shared profile writer.
async function saveLegacy(options, claw, readDocument) {
  const { globalDir, projectDir, scope, previousId, previousScope } = options;
  const id = sanitizeProfileId(options.id);
  const modelsDir = join(scope === 'project' ? projectDir : globalDir, 'models');
  const filePath = join(modelsDir, `${id}.json`);
  const oldJsonc = join(modelsDir, `${id}.jsonc`);
  if (!options.overwrite && (existsSync(filePath) || existsSync(oldJsonc))) throw new Error(`Model profile "${id}" already exists`);
  const payload = structuredClone(options.raw);
  if (options.keepExistingApiKey) {
    const candidates = [];
    if (previousId) {
      const previousDir = join(previousScope === 'project' ? projectDir : globalDir, 'models');
      const prevId = sanitizeProfileId(previousId);
      candidates.push(join(previousDir, `${prevId}.json`), join(previousDir, `${prevId}.jsonc`));
    }
    candidates.push(filePath, oldJsonc);
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      const existing = await readDocument(candidate).catch(() => undefined);
      if (!existing || typeof existing !== 'object') continue;
      preserveKey(payload, existing);
      if (payload.models && typeof payload.models === 'object' && existing.models && typeof existing.models === 'object') {
        for (const [alias, next] of Object.entries(payload.models)) preserveKey(next, existing.models[alias]);
      }
      break;
    }
  }
  if (typeof claw.parseModelProfileObject === 'function') claw.parseModelProfileObject(id, payload, filePath, scope);
  await mkdir(modelsDir, { recursive: true });
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  if (existsSync(oldJsonc)) await unlink(oldJsonc).catch(() => {});
  if (previousId && previousScope === scope && previousId !== id) {
    for (const ext of ['.json', '.jsonc']) {
      const prevPath = join(modelsDir, `${sanitizeProfileId(previousId)}${ext}`);
      if (!sameWorkspace(prevPath, filePath) && existsSync(prevPath)) await unlink(prevPath);
    }
  }
  return { id, filePath };
}

function preserveKey(next, previous) {
  if (next && typeof next === 'object' && !next.apiKey && !next.apiKeyEnv
    && typeof previous?.apiKey === 'string' && previous.apiKey.trim()) {
    next.apiKey = previous.apiKey;
  }
}
