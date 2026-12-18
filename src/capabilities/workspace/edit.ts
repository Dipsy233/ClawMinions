export function findMatchLines(haystack: string, needle: string, maxLines = 5): { count: number; lines: number[] } {
  let count = 0;
  const lines: number[] = [];
  let line = 1;
  let scanFrom = 0;
  let pos = haystack.indexOf(needle, 0);
  while (pos >= 0) {
    count++;
    if (lines.length < maxLines) {
      for (let i = scanFrom; i < pos; i++) if (haystack.charCodeAt(i) === 10) line++;
      scanFrom = pos;
      lines.push(line);
    }
    pos = haystack.indexOf(needle, pos + needle.length);
  }
  return { count, lines };
}


export function normalizeLineForFuzzy(line: string): string {
  return line
    .trimEnd()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

export function lineSpans(text: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10) {
      spans.push({ start, end: i });
      start = i + 1;
    }
  }
  return spans;
}

export function findSpanIndex(spans: ReadonlyArray<{ start: number; end: number }>, offset: number): number {
  let lo = 0;
  let hi = spans.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.end < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const PUNCTUATION_ONLY_RE = /^[\s{}[\]();,.:!?]+$/;

export function findClosestLines(normContent: string, normOld: string, limit = 3): Array<{ line: number; text: string }> {
  const candidates = normOld
    .split('\n')
    .map(l => normalizeLineForFuzzy(l).trim())
    .filter(l => l.length >= 4 && !PUNCTUATION_ONLY_RE.test(l));
  if (!candidates.length) return [];

  // Pick up to 3 distinct characteristic anchors: first, longest, and last non-punctuation lines
  // so that editing the single longest line still surfaces nearby matching context.
  const longest = [...candidates].sort((a, b) => b.length - a.length)[0]!;
  const anchors: Array<{ lower: string; minSubLen: number; tokens: string[] }> = [];
  const seenAnchors = new Set<string>();
  for (const rawAnchor of [candidates[0]!, longest, candidates[candidates.length - 1]!]) {
    const lower = rawAnchor.toLowerCase();
    if (seenAnchors.has(lower)) continue;
    seenAnchors.add(lower);
    anchors.push({
      lower,
      minSubLen: Math.max(4, Math.floor(lower.length * 0.4)),
      tokens: lower.split(/[^a-z0-9_\u4e00-\u9fff]+/i).filter(t => t.length >= 2),
    });
  }

  const lines = normContent.split('\n');
  const scored: Array<{ line: number; text: string; score: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!;
    const norm = normalizeLineForFuzzy(raw).trim().toLowerCase();
    if (!norm || PUNCTUATION_ONLY_RE.test(norm)) continue;
    let bestScore = 0;
    for (const anchor of anchors) {
      let score = 0;
      if (norm === anchor.lower) score = 100;
      else if (norm.includes(anchor.lower) || (norm.length >= anchor.minSubLen && anchor.lower.includes(norm))) score = 80;
      else if (anchor.tokens.length) {
        let hits = 0;
        for (const tok of anchor.tokens) if (norm.includes(tok)) hits++;
        if (hits > 0) score = Math.round((hits / anchor.tokens.length) * 60);
      }
      if (score > 0) {
        // Prefer richer, more specific anchors over tiny generic lines like `return 0;`
        const specificityBonus = Math.min(20, Math.floor(anchor.lower.length / 4));
        const weighted = score + specificityBonus;
        if (weighted > bestScore) bestScore = weighted;
      }
    }
    if (bestScore >= 30) scored.push({ line: i + 1, text: raw.trim().slice(0, 100), score: bestScore });
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  return scored.slice(0, limit).map(({ line, text }) => ({ line, text }));
}

function indentWidth(line: string): string {
  const match = line.match(/^[ \t]*/);
  return match ? match[0] : '';
}

function tryIndentNormalizedEdit(
  origLines: string[],
  normOld: string,
  normNew: string,
): string[] | undefined {
  const oldLines = normOld.split('\n');
  const nonEmptyOld = oldLines.filter(l => normalizeLineForFuzzy(l).trim().length > 0);
  if (oldLines.length < 2 || nonEmptyOld.length < 2 || oldLines.length > origLines.length) return undefined;
  const trimmedOld = oldLines.map(l => normalizeLineForFuzzy(l).trim());
  const trimmedContent = origLines.map(l => normalizeLineForFuzzy(l).trim());
  let matchIndex = -1;
  for (let i = 0; i <= trimmedContent.length - trimmedOld.length; i++) {
    let ok = true;
    for (let j = 0; j < trimmedOld.length; j++) {
      if (trimmedContent[i + j] !== trimmedOld[j]) { ok = false; break; }
    }
    if (ok) {
      if (matchIndex >= 0) return undefined; // Must be strictly unique.
      matchIndex = i;
    }
  }
  if (matchIndex < 0) return undefined;
  const firstNonEmptyOffset = oldLines.findIndex(l => l.trim().length > 0);
  const oldBaseIndent = indentWidth(oldLines[firstNonEmptyOffset]!);
  const actualBaseIndent = indentWidth(origLines[matchIndex + firstNonEmptyOffset]!);
  const newLines = normNew.split('\n').map(line => {
    if (!line.trim()) return '';
    if (oldBaseIndent && line.startsWith(oldBaseIndent)) {
      return actualBaseIndent + line.slice(oldBaseIndent.length);
    }
    const lineIndent = indentWidth(line);
    if (lineIndent.length >= oldBaseIndent.length) {
      return actualBaseIndent + lineIndent.slice(oldBaseIndent.length) + line.trimStart();
    }
    return actualBaseIndent + line.trimStart();
  });
  return [...origLines.slice(0, matchIndex), ...newLines, ...origLines.slice(matchIndex + oldLines.length)];
}

export function applyTextEdit(
  current: string,
  old: string,
  replacement: string,
  replaceAll: boolean,
  prefix: string,
): { next: string; replacements: number; indentAdjusted?: boolean } {
  if (!old) throw new Error(`${prefix}oldText must not be empty`);
  // Fast path: exact match on original bytes.
  const first = current.indexOf(old);
  if (first >= 0) {
    if (!replaceAll && current.indexOf(old, first + old.length) >= 0) {
      const info = findMatchLines(current, old);
      const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
      throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
    }
    const parts = current.split(old);
    const next = replaceAll ? parts.join(replacement) : current.slice(0, first) + replacement + current.slice(first + old.length);
    return { next, replacements: replaceAll ? parts.length - 1 : 1 };
  }
  // LF-normalized exact match (preserves original CRLF).
  const usesCrlf = current.includes('\r\n');
  const normContent = usesCrlf ? current.replace(/\r\n/g, '\n') : current;
  const normOld = old.replace(/\r\n/g, '\n');
  const normNew = replacement.replace(/\r\n/g, '\n');
  const normFirst = normContent.indexOf(normOld);
  if (normFirst >= 0) {
    if (!replaceAll && normContent.indexOf(normOld, normFirst + normOld.length) >= 0) {
      const info = findMatchLines(normContent, normOld);
      const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
      throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
    }
    const parts = normContent.split(normOld);
    const edited = replaceAll ? parts.join(normNew) : normContent.slice(0, normFirst) + normNew + normContent.slice(normFirst + normOld.length);
    return { next: usesCrlf ? edited.replace(/\n/g, '\r\n') : edited, replacements: replaceAll ? parts.length - 1 : 1 };
  }
  // Safe fuzzy fallback: trailing whitespace + smart quotes + Unicode dashes/spaces, modifying only matched lines.
  const origLines = normContent.split('\n');
  const fuzzyContent = origLines.map(normalizeLineForFuzzy).join('\n');
  const fuzzyOld = normOld.split('\n').map(normalizeLineForFuzzy).join('\n');
  const fuzzyFirst = fuzzyOld ? fuzzyContent.indexOf(fuzzyOld) : -1;
  if (fuzzyFirst >= 0) {
    const matches: Array<{ start: number; end: number }> = [];
    let pos = fuzzyFirst;
    while (pos >= 0) {
      matches.push({ start: pos, end: pos + fuzzyOld.length });
      if (!replaceAll && matches.length > 1) {
        const info = findMatchLines(fuzzyContent, fuzzyOld);
        const lineHint = info.lines.length ? ` at lines ${info.lines.join(', ')}${info.count > info.lines.length ? ', ...' : ''}` : '';
        throw new Error(`${prefix}oldText is ambiguous (${info.count} matches${lineHint}); include more context or set replaceAll`);
      }
      pos = fuzzyContent.indexOf(fuzzyOld, pos + fuzzyOld.length);
    }
    const origSpans = lineSpans(normContent);
    const fuzzySpans = lineSpans(fuzzyContent);
    const groups: Array<{ sIdx: number; eIdx: number; hits: Array<{ start: number; end: number }> }> = [];
    for (const hit of matches) {
      const sIdx = findSpanIndex(fuzzySpans, hit.start);
      const eIdx = findSpanIndex(fuzzySpans, hit.end);
      const prev = groups[groups.length - 1];
      if (prev && sIdx <= prev.eIdx) {
        prev.eIdx = Math.max(prev.eIdx, eIdx);
        prev.hits.push(hit);
      } else {
        groups.push({ sIdx, eIdx, hits: [hit] });
      }
    }
    let edited = normContent;
    for (let g = groups.length - 1; g >= 0; g--) {
      const group = groups[g]!;
      const fStart = fuzzySpans[group.sIdx]!.start;
      const fEnd = fuzzySpans[group.eIdx]!.end;
      let block = fuzzyContent.slice(fStart, fEnd);
      for (let h = group.hits.length - 1; h >= 0; h--) {
        const hit = group.hits[h]!;
        block = block.slice(0, hit.start - fStart) + normNew + block.slice(hit.end - fStart);
      }
      const oStart = origSpans[group.sIdx]!.start;
      const oEnd = origSpans[group.eIdx]!.end;
      edited = edited.slice(0, oStart) + block + edited.slice(oEnd);
    }
    return { next: usesCrlf ? edited.replace(/\n/g, '\r\n') : edited, replacements: matches.length };
  }
  // Strictly unique indentation-tolerant fallback for multi-line blocks (at least 2 non-empty lines).
  if (!replaceAll) {
    const indented = tryIndentNormalizedEdit(origLines, normOld, normNew);
    if (indented) {
      const edited = indented.join('\n');
      return { next: usesCrlf ? edited.replace(/\n/g, '\r\n') : edited, replacements: 1, indentAdjusted: true };
    }
  }
  // Actionable failure diagnostics: detect pasted "N| " prefixes from read, or suggest closest lines with ±4-line snippet.
  if (/^\s*\d+\|\s/m.test(normOld)) {
    const stripped = normOld.split('\n').map(l => l.replace(/^\s*\d+\| ?/, '')).map(normalizeLineForFuzzy).join('\n');
    if (stripped && fuzzyContent.includes(stripped)) {
      throw new Error(`${prefix}oldText not found because it includes "N| " line-number prefixes from read; pass raw file text without line numbers.`);
    }
  }
  const closest = findClosestLines(normContent, normOld);
  if (closest.length) {
    const hint = closest.map(c => `${c.line}: ${JSON.stringify(c.text)}`).join('; ');
    const center = closest[0]!.line - 1;
    const from = Math.max(0, center - 4);
    const to = Math.min(origLines.length - 1, center + 4);
    const snippet = origLines.slice(from, to + 1).map((text, idx) => `${from + idx + 1}| ${text}`).join('\n');
    throw new Error(`${prefix}oldText not found. Closest lines: ${hint}.\nContext around line ${closest[0]!.line}:\n${snippet}`);
  }
  throw new Error(`${prefix}oldText not found; read the local range first`);
}
