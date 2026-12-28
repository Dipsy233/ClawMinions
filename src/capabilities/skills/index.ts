import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import type { Capability } from '../../core/types/index.js';

export interface DiscoveredSkill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: 'global' | 'project';
  enabled: boolean;
  disableModelInvocation?: boolean;
}

interface ParsedFrontmatter {
  fields: Record<string, string>;
  body: string;
}

/** Zero-dependency YAML frontmatter parser for Agent Skills SKILL.md files. */
export function parseSkillMarkdown(raw: string): ParsedFrontmatter {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { fields: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  const altEnd = endIdx < 0 && normalized.endsWith('\n---') ? normalized.length - 4 : endIdx;
  if (altEnd < 0) return { fields: {}, body: normalized.trim() };

  const header = normalized.slice(4, altEnd);
  const body = normalized.slice(altEnd + 4).replace(/^\n+/, '').trim();
  const fields: Record<string, string> = {};
  let currentKey = '';
  let multiline = false;

  for (const line of header.split('\n')) {
    if (multiline) {
      if (/^\s+/.test(line)) {
        fields[currentKey] = `${fields[currentKey] ? `${fields[currentKey]} ` : ''}${line.trim()}`;
        continue;
      }
      multiline = false;
    }
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    let val = trimmed.slice(colon + 1).trim();
    if (val === '|' || val === '>') {
      currentKey = key;
      fields[key] = '';
      multiline = true;
      continue;
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    fields[key] = val;
  }
  return { fields, body };
}

async function scanSkillRoot(
  dir: string,
  source: 'global' | 'project',
  disabled: ReadonlySet<string>,
): Promise<{ skills: DiscoveredSkill[]; warnings: string[] }> {
  const skills: DiscoveredSkill[] = [];
  const warnings: string[] = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { skills, warnings };
    throw err;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    let mdPath: string | undefined;
    let baseDir = dir;
    let fallbackName = entry.name;

    if (entry.isDirectory()) {
      const candidate = join(full, 'SKILL.md');
      const st = await stat(candidate).catch(() => undefined);
      if (!st?.isFile()) continue;
      mdPath = candidate;
      baseDir = full;
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md') && entry.name.toLowerCase() !== 'readme.md') {
      mdPath = full;
      fallbackName = entry.name.slice(0, -3);
    }
    if (!mdPath) continue;

    try {
      const content = await readFile(mdPath, 'utf8');
      const { fields } = parseSkillMarkdown(content);
      const name = (fields.name?.trim() || fallbackName).trim();
      const description = (fields.description ?? '').trim();
      if (!name || !description) {
        warnings.push(`Skill skipped (${mdPath}): missing required frontmatter description`);
        continue;
      }
      const disableModel = fields['disable-model-invocation'] === 'true';
      skills.push({
        name,
        description: description.slice(0, 1024),
        filePath: resolve(mdPath),
        baseDir: resolve(baseDir),
        source,
        enabled: !disabled.has(name),
        ...(disableModel ? { disableModelInvocation: true } : {}),
      });
    } catch (err) {
      warnings.push(`Skill failed to read (${mdPath}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { skills, warnings };
}

/**
 * Discover skills across global (`~/.clawminions/skills`) and project (`<workspace>/.clawminions/skills`).
 * Project skills override global skills of the same name.
 */
export async function discoverSkills(options: {
  globalDir?: string;
  projectDir?: string;
  disabledSkills?: Iterable<string>;
}): Promise<{ skills: DiscoveredSkill[]; warnings: string[] }> {
  const disabled = new Set(options.disabledSkills ?? []);
  const byName = new Map<string, DiscoveredSkill>();
  const warnings: string[] = [];

  if (options.globalDir) {
    const res = await scanSkillRoot(options.globalDir, 'global', disabled);
    warnings.push(...res.warnings);
    for (const s of res.skills) byName.set(s.name, s);
  }
  if (options.projectDir && options.projectDir !== options.globalDir) {
    const res = await scanSkillRoot(options.projectDir, 'project', disabled);
    warnings.push(...res.warnings);
    for (const s of res.skills) byName.set(s.name, s);
  }
  return { skills: [...byName.values()], warnings };
}

async function listSkillAssets(baseDir: string, skillFile: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, relPrefix: string, depth: number): Promise<void> => {
    if (depth > 2 || out.length >= 30) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= 30) break;
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const full = join(dir, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await walk(full, rel, depth + 1);
      } else if (resolve(full) !== resolve(skillFile)) {
        out.push(rel);
      }
    }
  };
  if (basename(skillFile).toUpperCase() === 'SKILL.MD') {
    await walk(baseDir, '', 0);
  }
  return out;
}

/** Read full SKILL.md instructions and bundled relative asset paths on demand. */
export async function loadSkillBody(skill: DiscoveredSkill): Promise<{
  name: string;
  description: string;
  baseDir: string;
  bundledFiles: string[];
  instructions: string;
}> {
  const raw = await readFile(skill.filePath, 'utf8');
  const { body } = parseSkillMarkdown(raw);
  const bundledFiles = await listSkillAssets(skill.baseDir, skill.filePath);
  return {
    name: skill.name,
    description: skill.description,
    baseDir: skill.baseDir,
    bundledFiles,
    instructions: body || raw.trim(),
  };
}

/** Format an explicit `/skill:<name> [task]` user prompt with full skill instructions and task context. */
export async function formatSkillUserPrompt(skill: DiscoveredSkill, taskText?: string): Promise<string> {
  const loaded = await loadSkillBody(skill);
  const filesLine = loaded.bundledFiles.length
    ? `\nBundled files (relative to ${loaded.baseDir}): ${loaded.bundledFiles.join(', ')}`
    : '';
  const tail = taskText?.trim() ? `\n\nUser request:\n${taskText.trim()}` : '\n\nFollow this skill for the current task.';
  return `[Skill: ${loaded.name} | Base directory: ${loaded.baseDir}]${filesLine}\n\n${loaded.instructions}${tail}`;
}

export function isModelSkill(skill: DiscoveredSkill): boolean {
  return skill.enabled && !skill.disableModelInvocation;
}

export function findSkill(skills: readonly DiscoveredSkill[], name: string): DiscoveredSkill | undefined {
  const exact = skills.find(skill => skill.name === name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  return skills.find(skill => skill.name.toLowerCase() === lower);
}

/**
 * Create the read-only `skill.load` capability backed by a live skill lookup callback
 * (so `/reload` or toggling skills updates available skills immediately).
 */
export function createSkillCapability(getSkills: () => ReadonlyArray<DiscoveredSkill>): Capability {
  return {
    name: 'skill',
    aliases: ['skill.load', 'skill__load'],
    description: 'Load full SKILL.md instructions and bundled file paths for a named skill.',
    readOnly: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill name from Available skills' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async execute(args, context) {
      if (context.signal.aborted) throw new Error('Aborted');
      const requested = typeof args.name === 'string' ? args.name.trim() : '';
      if (!requested) throw new Error('name must be a nonempty string');
      const active = getSkills().filter(isModelSkill);
      const found = findSkill(active, requested);
      if (!found) {
        const names = active.map(s => s.name);
        throw new Error(names.length ? `Unknown or disabled skill "${requested}". Available: ${names.join(', ')}` : `Skill "${requested}" not found`);
      }
      return loadSkillBody(found);
    },
  };
}
