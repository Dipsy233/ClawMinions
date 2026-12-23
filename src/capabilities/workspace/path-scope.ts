export function matchesPathPattern(relPosixPath: string, rawPattern: string): boolean {
  return compilePathPattern(rawPattern)(relPosixPath.replace(/\\/g, '/').replace(/^\.\//, ''));
}

export function compilePathPattern(rawPattern: string): (rel: string) => boolean {
  const pat = rawPattern.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!pat || pat === '.' || pat === '**') return () => true;
  const flags = process.platform === 'win32' ? 'i' : '';
  if (!pat.includes('*') && !pat.includes('?')) {
    const prefix = flags ? pat.toLowerCase() : pat;
    return rel => {
      const name = flags ? rel.toLowerCase() : rel;
      return name === prefix || name.startsWith(`${prefix}/`);
    };
  }
  const regexBody = pat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '__GLOBSTAR_MID__')
    .replace(/^\*\*\//, '__GLOBSTAR_LEAD__')
    .replace(/\/\*\*$/, '__GLOBSTAR_TAIL__')
    .replace(/\*\*/g, '__GLOBSTAR_ANY__')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/__GLOBSTAR_MID__/g, '(?:/.+)?/')
    .replace(/__GLOBSTAR_LEAD__/g, '(?:.+/)?')
    .replace(/__GLOBSTAR_TAIL__/g, '(?:/.*)?')
    .replace(/__GLOBSTAR_ANY__/g, '.*');
  const re = new RegExp(`^${regexBody}$`, flags);
  return rel => re.test(rel);
}

export function isPathAllowedByScope(relPosixPath: string, writablePaths: string[]): boolean {
  const includes: string[] = [];
  const excludes: string[] = [];
  for (const raw of writablePaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      const neg = trimmed.slice(1).trim();
      // A bare exclusion glob (e.g. !*.test.ts) applies within every included directory.
      if (neg) excludes.push(/[?*]/.test(neg) && !/[\\/]/.test(neg) ? `**/${neg}` : neg);
    } else {
      includes.push(trimmed);
    }
  }
  if (excludes.some(pat => matchesPathPattern(relPosixPath, pat))) return false;
  if (!includes.length) return true;
  return includes.some(pat => matchesPathPattern(relPosixPath, pat));
}

