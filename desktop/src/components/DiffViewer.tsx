import { SyntaxText } from '@claw-web/components/CodeBlock';
import React, { useMemo, useState } from 'react';

export interface DiffViewerProps {
  path?: string;
  lines: string[];
  maxLines?: number;
  compact?: boolean;
  onExpandAll?: () => void;
}

interface ParsedDiffRow {
  kind: 'meta' | 'hunk' | 'context' | 'del' | 'add';
  raw: string;
  content: string;
  oldLine?: number;
  newLine?: number;
  /** Paired sibling content for intra-line word/character diff highlighting */
  pairContent?: string;
}

const HUNK_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function isDiffMetaLine(line: string): boolean {
  return (
    line.startsWith('diff --git ') ||
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ') ||
    line.startsWith('new file mode ') ||
    line.startsWith('deleted file mode ') ||
    line.startsWith('similarity index ') ||
    line.startsWith('rename from ') ||
    line.startsWith('rename to ') ||
    line.startsWith('Binary files ') ||
    line.startsWith('\\ No newline at end of file')
  );
}

/**
 * Tokenize a line into words, whitespace runs, and punctuation symbols
 * so intra-line diffing snaps cleanly to token boundaries when possible.
 */
function tokenizeLine(text: string): string[] {
  if (!text) return [];
  return text.match(/[A-Za-z0-9_$\u4e00-\u9fff]+|\s+|[^\sA-Za-z0-9_$\u4e00-\u9fff]/g) ?? [text];
}

export interface IntraLineParts {
  prefix: string;
  changed: string;
  suffix: string;
}

/**
 * Compute lightweight word/character-level common prefix & suffix between paired `-` and `+` lines.
 * Snaps to word/token boundaries first; falls back to character boundaries when a single long token changed.
 */
export function splitIntraLineDiff(primary: string, counterpart: string): IntraLineParts {
  if (!primary || primary === counterpart) {
    return { prefix: primary, changed: '', suffix: '' };
  }

  const aTokens = tokenizeLine(primary);
  const bTokens = tokenizeLine(counterpart);

  let preTok = 0;
  const minTok = Math.min(aTokens.length, bTokens.length);
  while (preTok < minTok && aTokens[preTok] === bTokens[preTok]) {
    preTok++;
  }

  let sufTok = 0;
  while (
    sufTok < aTokens.length - preTok &&
    sufTok < bTokens.length - preTok &&
    aTokens[aTokens.length - 1 - sufTok] === bTokens[bTokens.length - 1 - sufTok]
  ) {
    sufTok++;
  }

  if (preTok > 0 || sufTok > 0) {
    const prefix = aTokens.slice(0, preTok).join('');
    const suffix = sufTok > 0 ? aTokens.slice(aTokens.length - sufTok).join('') : '';
    const changed = aTokens.slice(preTok, aTokens.length - sufTok).join('');
    return { prefix, changed, suffix };
  }

  // Fallback to character-level common prefix/suffix when the entire line is a single token or URL
  let preChar = 0;
  const minChar = Math.min(primary.length, counterpart.length);
  while (preChar < minChar && primary.charCodeAt(preChar) === counterpart.charCodeAt(preChar)) {
    preChar++;
  }
  let sufChar = 0;
  while (
    sufChar < primary.length - preChar &&
    sufChar < counterpart.length - preChar &&
    primary.charCodeAt(primary.length - 1 - sufChar) === counterpart.charCodeAt(counterpart.length - 1 - sufChar)
  ) {
    sufChar++;
  }

  if (preChar === 0 && sufChar === 0) {
    return { prefix: '', changed: primary, suffix: '' };
  }

  return {
    prefix: primary.slice(0, preChar),
    changed: primary.slice(preChar, primary.length - sufChar),
    suffix: sufChar > 0 ? primary.slice(primary.length - sufChar) : '',
  };
}

/**
 * Parse unified diff lines (with or without `@@ -old,len +new,len @@` hunk headers)
 * into dual line-number rows and pair adjacent `-` / `+` blocks for intra-line word diff.
 */
export function parseUnifiedDiffRows(lines: readonly string[]): ParsedDiffRow[] {
  const hasDiffMarkers = lines.some(
    (l) =>
      l.startsWith('@@') ||
      (l.startsWith('+') && !l.startsWith('+++')) ||
      (l.startsWith('-') && !l.startsWith('---')),
  );

  // Plain file preview fallback (not a unified diff)
  if (!hasDiffMarkers) {
    if (lines.length === 1 && lines[0]?.startsWith('(')) {
      return [{ kind: 'meta', raw: lines[0], content: lines[0] }];
    }
    return lines.map((line, idx) => ({
      kind: 'context',
      raw: line,
      content: line,
      oldLine: idx + 1,
      newLine: idx + 1,
    }));
  }

  const rows: ParsedDiffRow[] = [];
  let oldLn = 1;
  let newLn = 1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const hunkMatch = line.match(HUNK_RE);
    if (hunkMatch) {
      oldLn = Number(hunkMatch[1] || 1);
      newLn = Number(hunkMatch[3] || 1);
      rows.push({ kind: 'hunk', raw: line, content: line });
      continue;
    }
    if (isDiffMetaLine(line)) {
      rows.push({ kind: 'meta', raw: line, content: line });
      continue;
    }
    if (line.startsWith('-')) {
      rows.push({
        kind: 'del',
        raw: line,
        content: line.slice(1),
        oldLine: oldLn++,
      });
      continue;
    }
    if (line.startsWith('+')) {
      rows.push({
        kind: 'add',
        raw: line,
        content: line.slice(1),
        newLine: newLn++,
      });
      continue;
    }
    rows.push({
      kind: 'context',
      raw: line,
      content: line.startsWith(' ') ? line.slice(1) : line,
      oldLine: oldLn++,
      newLine: newLn++,
    });
  }

  // Pair adjacent contiguous `-` runs with immediately following `+` runs for intra-line word highlighting
  for (let i = 0; i < rows.length; ) {
    if (rows[i]?.kind !== 'del') {
      i++;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]?.kind === 'del') i++;
    const delEnd = i;
    const addStart = i;
    while (i < rows.length && rows[i]?.kind === 'add') i++;
    const addEnd = i;

    const delCount = delEnd - delStart;
    const addCount = addEnd - addStart;
    if (delCount > 0 && addCount > 0) {
      const pairCount = Math.min(delCount, addCount);
      for (let k = 0; k < pairCount; k++) {
        const delRow = rows[delStart + k]!;
        const addRow = rows[addStart + k]!;
        delRow.pairContent = addRow.content;
        addRow.pairContent = delRow.content;
      }
    }
  }

  return rows;
}

/**
 * Compute lightweight unified diff lines (`@@ -a,b +c,d @@`, ` `, `-`, `+`) from `oldText` and `newText`.
 * Used by inline tool traces (`CollapsibleTrace`) and `buildInlineEditDiffLines`.
 */
export function computeUnifiedInlineDiff(
  oldText: string,
  newText: string,
  maxLines = 160,
): string[] {
  const a = oldText ? oldText.replace(/\r\n/g, '\n').split('\n') : [];
  const b = newText ? newText.replace(/\r\n/g, '\n').split('\n') : [];

  if (a.length === 0 && b.length === 0) return [];
  if (a.length === 0) {
    const sliced = b.slice(0, maxLines);
    return [`@@ -0,0 +1,${sliced.length} @@`, ...sliced.map((l) => `+${l}`)];
  }
  if (b.length === 0) {
    const sliced = a.slice(0, maxLines);
    return [`@@ -1,${sliced.length} +0,0 @@`, ...sliced.map((l) => `-${l}`)];
  }

  let pre = 0;
  const minLen = Math.min(a.length, b.length);
  while (pre < minLen && a[pre] === b[pre]) pre++;

  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf] === b[b.length - 1 - suf]
  ) {
    suf++;
  }

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);

  const ctxLeadStart = Math.max(0, pre - 2);
  const ctxTailEnd = Math.min(suf, 2);
  const leadLines = a.slice(ctxLeadStart, pre);
  const tailLines = suf > 0 ? a.slice(a.length - suf, a.length - suf + ctxTailEnd) : [];

  const midDiff: string[] = [];
  if (aMid.length * bMid.length <= 16_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i]![j] =
          aMid[i] === bMid[j]
            ? (dp[i + 1]![j + 1] ?? 0) + 1
            : Math.max(dp[i + 1]![j] ?? 0, dp[i]![j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        midDiff.push(` ${aMid[i]!}`);
        i++;
        j++;
      } else if ((dp[i + 1]![j] ?? 0) >= (dp[i]![j + 1] ?? 0)) {
        midDiff.push(`-${aMid[i]!}`);
        i++;
      } else {
        midDiff.push(`+${bMid[j]!}`);
        j++;
      }
    }
    while (i < m) midDiff.push(`-${aMid[i++]!}`);
    while (j < n) midDiff.push(`+${bMid[j++]!}`);
  } else {
    for (const l of aMid) midDiff.push(`-${l}`);
    for (const l of bMid) midDiff.push(`+${l}`);
  }

  const oldStart = ctxLeadStart + 1;
  const newStart = ctxLeadStart + 1;
  const oldLen = leadLines.length + aMid.length + tailLines.length;
  const newLen = leadLines.length + bMid.length + tailLines.length;

  const out = [
    `@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`,
    ...leadLines.map((l) => ` ${l}`),
    ...midDiff,
    ...tailLines.map((l) => ` ${l}`),
  ];

  return out.length > maxLines ? out.slice(0, maxLines) : out;
}

/**
 * Parse `edit` / `write` tool JSON arguments (`oldText`/`newText`, `edits[]`, or `content`)
 * into lightweight unified diff lines for inline previewing.
 */
export function buildInlineEditDiffLines(toolArgsJson?: string): string[] | null {
  if (!toolArgsJson) return null;
  const trimmed = toolArgsJson.trim();
  if (!trimmed.startsWith('{')) return null;

  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;

    if (typeof parsed.oldText === 'string' || typeof parsed.newText === 'string') {
      const oldText = typeof parsed.oldText === 'string' ? parsed.oldText : '';
      const newText = typeof parsed.newText === 'string' ? parsed.newText : '';
      const lines = computeUnifiedInlineDiff(oldText, newText);
      if (typeof parsed.startLine === 'number' && Number.isFinite(parsed.startLine) && lines[0]?.startsWith('@@')) {
        const start = Math.max(1, Math.floor(parsed.startLine));
        const oldLen = oldText ? oldText.replace(/\r\n/g, '\n').split('\n').length : 0;
        const newLen = newText ? newText.replace(/\r\n/g, '\n').split('\n').length : 0;
        lines[0] = `@@ -${start},${oldLen} +${start},${newLen} @@`;
      }
      return lines.length > 0 ? lines : null;
    }

    if (Array.isArray(parsed.edits) && parsed.edits.length > 0) {
      const combined: string[] = [];
      for (const item of parsed.edits) {
        if (!item || typeof item !== 'object') continue;
        const ed = item as Record<string, unknown>;
        const oldText = typeof ed.oldText === 'string' ? ed.oldText : '';
        const newText = typeof ed.newText === 'string' ? ed.newText : '';
        if (!oldText && !newText) continue;
        const chunk = computeUnifiedInlineDiff(oldText, newText, 60);
        if (typeof ed.startLine === 'number' && Number.isFinite(ed.startLine) && chunk[0]?.startsWith('@@')) {
          const start = Math.max(1, Math.floor(ed.startLine));
          const oldLen = oldText ? oldText.replace(/\r\n/g, '\n').split('\n').length : 0;
          const newLen = newText ? newText.replace(/\r\n/g, '\n').split('\n').length : 0;
          chunk[0] = `@@ -${start},${oldLen} +${start},${newLen} @@`;
        }
        combined.push(...chunk);
        if (combined.length >= 180) break;
      }
      return combined.length > 0 ? combined.slice(0, 180) : null;
    }

    if (typeof parsed.content === 'string' && parsed.content.length > 0) {
      const contentLines = parsed.content.replace(/\r\n/g, '\n').split('\n');
      const limit = Math.min(contentLines.length, 80);
      return [
        `@@ -0,0 +1,${contentLines.length} @@`,
        ...contentLines.slice(0, limit).map((l) => `+${l}`),
      ];
    }
  } catch {
    return null;
  }

  return null;
}

const ROW_GRID_STYLE: React.CSSProperties = {
  display: 'grid',
  gridTemplateColumns: '40px 40px 18px minmax(0, 1fr)',
  alignItems: 'baseline',
  padding: '0 10px 0 4px',
};

const LN_STYLE: React.CSSProperties = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  textAlign: 'right',
  paddingRight: 8,
  color: 'var(--dim)',
  fontSize: '0.9em',
  fontVariantNumeric: 'tabular-nums',
  opacity: 0.78,
};

const SIGN_STYLE: React.CSSProperties = {
  userSelect: 'none',
  WebkitUserSelect: 'none',
  textAlign: 'center',
  opacity: 0.75,
};

export function DiffViewer({ lines, path, maxLines, compact = false, onExpandAll }: DiffViewerProps) {
  const file = path ?? lines.find(line => line.startsWith('+++ '))?.slice(4) ?? '';
  const extension = file.split('.').pop() ?? '';
  const language = ({ ts: 'typescript', tsx: 'tsx', js: 'javascript', jsx: 'jsx', py: 'python', sh: 'bash', json: 'json', css: 'css', html: 'markup' } as Record<string, string>)[extension] ?? 'plain';
  const [expandedFolds, setExpandedFolds] = useState<Set<number>>(new Set());
  const [showAllLines, setShowAllLines] = useState(false);

  const parsedRows = useMemo(() => parseUnifiedDiffRows(lines), [lines]);
  const truncatedByMax = Boolean(maxLines && maxLines > 0 && !showAllLines && parsedRows.length > maxLines);
  const visibleRows = truncatedByMax ? parsedRows.slice(0, maxLines) : parsedRows;

  const chunks: React.ReactNode[] = [];

  for (let i = 0; i < visibleRows.length; ) {
    const start = i;
    if (visibleRows[i]?.kind === 'context') {
      while (i < visibleRows.length && visibleRows[i]?.kind === 'context') i++;
      const count = i - start;
      const foldThreshold = compact ? 3 : 4;
      if (count > foldThreshold && !expandedFolds.has(start)) {
        const firstRow = visibleRows[start]!;
        const lastRow = visibleRows[i - 1]!;
        const rangeHint =
          firstRow.newLine !== undefined && lastRow.newLine !== undefined
            ? ` (L${firstRow.newLine}–${lastRow.newLine})`
            : '';
        chunks.push(
          <div key={`fold-${start}`} className="diff-row is-fold">
            <button
              type="button"
              className="diff-fold-btn diff-context pill-btn"
              onClick={() => setExpandedFolds((old) => new Set([...old, start]))}
            >
              展开 {count} 行未修改上下文{rangeHint}
            </button>
          </div>,
        );
        continue;
      }
    } else {
      i++;
    }

    for (let j = start; j < i; j++) {
      const row = visibleRows[j]!;
      if (row.kind === 'hunk' || row.kind === 'meta') {
        chunks.push(
          <div
            key={j}
            className={`diff-row ${row.kind === 'hunk' ? 'is-hunk hunk' : 'diff-meta'}`}
            style={{
              padding: '1px 12px',
              color: row.kind === 'meta' ? 'var(--dim)' : undefined,
            }}
          >
            {row.raw || ' '}
          </div>,
        );
        continue;
      }

      const rowCls =
        row.kind === 'add' ? 'is-add plus' : row.kind === 'del' ? 'is-del minus' : 'is-ctx';
      const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '-' : ' ';

      let codeNode: React.ReactNode = <SyntaxText text={row.content || ' '} language={language} />;
      if (row.pairContent !== undefined && (row.kind === 'del' || row.kind === 'add')) {
        const parts = splitIntraLineDiff(row.content, row.pairContent);
        if (parts.changed) {
          const markCls = row.kind === 'del' ? 'diff-word-del' : 'diff-word-add';
          codeNode = (
            <>
              <SyntaxText text={parts.prefix} language={language} />
              <mark className={markCls}><SyntaxText text={parts.changed} language={language} /></mark>
              <SyntaxText text={parts.suffix} language={language} />
            </>
          );
        }
      }

      chunks.push(
        <div key={j} className={`diff-row ${rowCls}`} style={ROW_GRID_STYLE}>
          <span className="diff-ln diff-ln-old" style={LN_STYLE}>
            {row.oldLine ?? ''}
          </span>
          <span className="diff-ln diff-ln-new" style={LN_STYLE}>
            {row.newLine ?? ''}
          </span>
          <span className="diff-sign" style={SIGN_STYLE}>
            {sign}
          </span>
          <span className="diff-code" style={{ minWidth: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
            {codeNode}
          </span>
        </div>,
      );
    }
  }

  return (
    <div className={`diff-viewer ${compact ? 'is-compact' : ''}`}>
      <pre className="diff-viewer-pre" style={compact ? { margin: '6px 0', padding: '8px 0', fontSize: 12 } : undefined}>
        {chunks}
      </pre>
      {truncatedByMax && (
        <button
          type="button"
          className="diff-fold-btn diff-context pill-btn"
          onClick={() => {
            if (onExpandAll) onExpandAll();
            else setShowAllLines(true);
          }}
        >
          展开剩余 {parsedRows.length - (maxLines ?? 0)} 行差异
        </button>
      )}
    </div>
  );
}
