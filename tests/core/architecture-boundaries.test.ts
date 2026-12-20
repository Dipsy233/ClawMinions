import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');

const TOP_LEVEL_DOMAINS = new Set([
  'core',
  'runners',
  'adapters',
  'capabilities',
  'host',
  'config',
  'cli',
  'tui',
  'shared',
]);

async function collectTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...await collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out.sort();
}

function stripComments(source: string): string {
  // Replace block comments and line comments (// ...) while ignoring :// inside string URLs and preserving newlines.
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\'"])\/\/.*$/gm, '$1');
}

interface ParsedImport {
  specifier: string;
  line: number;
}

function extractModuleSpecifiers(source: string): ParsedImport[] {
  const cleaned = stripComments(source);
  const results: ParsedImport[] = [];
  const lineAt = (offset: number): number => {
    let line = 1;
    for (let i = 0; i < offset; i++) {
      if (cleaned.charCodeAt(i) === 10) line++;
    }
    return line;
  };

  // 1. Static import/export ... from 'specifier'
  const fromRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\w*\s{},$]+?\s+from\s+)['"]([^'"]+)['"]/g;
  for (const match of cleaned.matchAll(fromRe)) {
    results.push({ specifier: match[1]!, line: lineAt(match.index ?? 0) });
  }

  // 2. Side-effect import 'specifier'
  const sideEffectRe = /\bimport\s+['"]([^'"]+)['"]/g;
  for (const match of cleaned.matchAll(sideEffectRe)) {
    results.push({ specifier: match[1]!, line: lineAt(match.index ?? 0) });
  }

  // 3. Dynamic import('specifier') and TypeScript inline import('specifier').Type
  const dynamicRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const match of cleaned.matchAll(dynamicRe)) {
    results.push({ specifier: match[1]!, line: lineAt(match.index ?? 0) });
  }

  return results;
}

function toPosixRel(fullPath: string): string {
  return path.relative(SRC_ROOT, fullPath).split(path.sep).join('/');
}

/**
 * Logical module ownership key for boundary checks:
 * - core/<subpkg>        (e.g. core/types, core/runtime, core/capability, core/mailbox)
 * - runners/<subpkg>     (e.g. runners/llm-loop)
 * - adapters/<subpkg>    (e.g. adapters/llm, adapters/attachments, adapters/snapshot, adapters/telemetry)
 * - capabilities/<subpkg>(e.g. capabilities/org, capabilities/workspace, capabilities/mcp, capabilities/skills)
 * - shared/view          (view state/reducer layer)
 * - shared               (top-level shared utility files src/shared/<tool>.ts)
 * - host | config | cli | tui
 * - root                 (src/index.ts top-level package aggregator)
 */
function moduleUnitOf(relPosix: string): { top: string; unit: string } {
  const parts = relPosix.split('/');
  if (parts.length === 1) return { top: 'root', unit: 'root' };
  const top = parts[0]!;
  if (top === 'core' || top === 'runners' || top === 'adapters' || top === 'capabilities') {
    return { top, unit: parts.length >= 2 ? `${top}/${parts[1]!}` : top };
  }
  if (top === 'shared') {
    return parts[1] === 'view' ? { top: 'shared', unit: 'shared/view' } : { top: 'shared', unit: 'shared' };
  }
  return { top, unit: top };
}

function isPublicBarrelTarget(targetRelJs: string): boolean {
  const parts = targetRelJs.split('/');
  const top = parts[0]!;
  if (top === 'shared') {
    // Either src/shared/<top-tool>.js or src/shared/view/index.js
    if (parts.length === 2 && parts[1]!.endsWith('.js')) return true;
    if (parts.length === 3 && parts[1] === 'view' && parts[2] === 'index.js') return true;
    return false;
  }
  if (top === 'core' || top === 'runners' || top === 'adapters' || top === 'capabilities') {
    // Each subpackage exposes src/<top>/<subpkg>/index.js
    return parts.length === 3 && parts[2] === 'index.js';
  }
  if (top === 'host' || top === 'config' || top === 'cli' || top === 'tui') {
    // Single-level top domains expose src/<top>/index.js
    return parts.length === 2 && parts[1] === 'index.js';
  }
  return false;
}

test('architecture guardrails: core zero external dependencies, shared/view isolation, and strict cross-module barrel imports', async () => {
  const files = await collectTsFiles(SRC_ROOT);
  assert.ok(files.length > 50, 'must scan the TypeScript source tree under src/');

  const coreViolations: string[] = [];
  const sharedViewViolations: string[] = [];
  const barrelViolations: string[] = [];

  for (const file of files) {
    const relFile = toPosixRel(file);
    const source = await readFile(file, 'utf8');
    const imports = extractModuleSpecifiers(source);
    const fromOwner = moduleUnitOf(relFile);

    for (const { specifier, line } of imports) {
      const loc = `src/${relFile}:${line}`;

      // Guard a: src/core/** must have zero node:*, third-party package, or outer-module imports.
      if (fromOwner.top === 'core') {
        if (!specifier.startsWith('.')) {
          coreViolations.push(`${loc} imports external/builtin module "${specifier}"`);
          continue;
        }
        const resolved = path.resolve(path.dirname(file), specifier);
        const targetRel = toPosixRel(resolved);
        if (targetRel.startsWith('..') || !targetRel.startsWith('core/')) {
          coreViolations.push(`${loc} escapes src/core/ via "${specifier}" -> "${targetRel}"`);
          continue;
        }
      }

      if (!specifier.startsWith('.')) {
        // Guard b (non-relative): src/shared/view/** must stay pure (no node:* or external SDKs either, or outer layers).
        if (fromOwner.unit === 'shared/view') {
          sharedViewViolations.push(`${loc} imports external/builtin module "${specifier}"`);
        }
        continue;
      }

      const resolved = path.resolve(path.dirname(file), specifier);
      const targetRel = toPosixRel(resolved);
      if (targetRel.startsWith('..')) {
        barrelViolations.push(`${loc} resolves outside src/ via "${specifier}"`);
        continue;
      }
      const toOwner = moduleUnitOf(targetRel);

      // Guard b: src/shared/view/** zero cross-layer imports (no core runtime, tui, cli, adapters, capabilities, host, config).
      if (fromOwner.unit === 'shared/view' && toOwner.unit !== 'shared/view') {
        sharedViewViolations.push(`${loc} imports across layer "${specifier}" (target: src/${targetRel})`);
      }

      // Guard c: Cross-top-level-domain imports (and any external module accessing shared/view or sibling subpackages)
      // must 100% go through the target module's public index.js barrel (or src/shared/<top-tool>.js).
      // Root package entry src/index.ts is the top-level public facade re-exporting barrels; check it if you want or enforce barrel access across domains.
      if (fromOwner.top === 'root') continue;

      const crossesTopDomain =
        TOP_LEVEL_DOMAINS.has(fromOwner.top)
        && TOP_LEVEL_DOMAINS.has(toOwner.top)
        && fromOwner.top !== toOwner.top;
      const accessesSharedViewExternally = toOwner.unit === 'shared/view' && fromOwner.unit !== 'shared/view';
      const crossesSubpackage = fromOwner.unit !== toOwner.unit && (
        fromOwner.top === 'core'
        || fromOwner.top === 'runners'
        || fromOwner.top === 'adapters'
        || fromOwner.top === 'capabilities'
      );

      if (crossesTopDomain || accessesSharedViewExternally || crossesSubpackage) {
        if (!isPublicBarrelTarget(targetRel)) {
          barrelViolations.push(
            `${loc} penetrates private file "src/${targetRel}" via "${specifier}" (must import public index.js barrel or src/shared/<tool>.js)`,
          );
        }
      }
    }
  }

  assert.deepEqual(coreViolations, [], `src/core/** boundary violations:\n${coreViolations.join('\n')}`);
  assert.deepEqual(sharedViewViolations, [], `src/shared/view/** isolation violations:\n${sharedViewViolations.join('\n')}`);
  assert.deepEqual(barrelViolations, [], `Cross-module barrel violations:\n${barrelViolations.join('\n')}`);
});
