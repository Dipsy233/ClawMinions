import React, { memo, useMemo } from 'react';
import type { MemberIdentity } from '../lib/mentions';
import { CodeBlock } from './CodeBlock';
import { MarkdownImage } from './ImagePreview';
import { IdentityScope, MentionText } from './Mentions';

/**
 * Validate hyperlink URLs: only allow safe `http:`, `https:`, and `mailto:` protocols.
 * Rejects `javascript:`, `data:`, `vbscript:`, `file:`, and malformed schemes to guarantee zero XSS.
 */
export function sanitizeMarkdownUrl(rawUrl: string, kind: 'link' | 'image' = 'link'): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (/^https?:\/\/[^\s<>]+$/i.test(trimmed)) return trimmed;
  if (kind === 'link' && /^mailto:[^\s<>]+$/i.test(trimmed)) return trimmed;
  if (kind === 'image' && /^\/api\/attachments\/[a-zA-Z0-9._-]+$/i.test(trimmed)) return trimmed;
  return null;
}

const INLINE_TOKEN_PATTERN =
  /(`[^`\n]+`|!\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)|\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"\n]*")?\)|\*\*\*([^*\n]+)\*\*\*|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|(?<![*\w])\*([^*\n]+)\*(?!\*))/;

export function renderInline(text: string, depth = 0): React.ReactNode[] {
  if (!text || depth > 6) return text ? [text] : [];
  const nodes: React.ReactNode[] = [];
  const regex = new RegExp(INLINE_TOKEN_PATTERN.source, 'g');
  let last = 0;
  let match: RegExpExecArray | null;
  let k = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(<MentionText key={k++} text={text.slice(last, match.index)} />);
    }
    const token = match[0];

    if (token.startsWith('`')) {
      nodes.push(<code key={k++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('![')) {
      const alt = match[2] ?? '';
      const url = sanitizeMarkdownUrl(match[3] ?? '', 'image');
      if (url) {
        nodes.push(
          <MarkdownImage key={k++} src={url} alt={alt} />,
        );
      } else {
        nodes.push(alt ? `[${alt}]` : token);
      }
    } else if (token.startsWith('[')) {
      const label = match[4] ?? '';
      const url = sanitizeMarkdownUrl(match[5] ?? '', 'link');
      if (url) {
        nodes.push(
          <a
            key={k++}
            className="md-link"
            href={url}
            target="_blank"
            rel="noopener noreferrer"
          >
            {renderInline(label, depth + 1)}
          </a>,
        );
      } else {
        nodes.push(token);
      }
    } else if (match[6] !== undefined) {
      nodes.push(
        <strong key={k++}>
          <em>{renderInline(match[6], depth + 1)}</em>
        </strong>,
      );
    } else if (match[7] !== undefined) {
      nodes.push(<strong key={k++}>{renderInline(match[7], depth + 1)}</strong>);
    } else if (match[8] !== undefined) {
      nodes.push(<del key={k++}>{renderInline(match[8], depth + 1)}</del>);
    } else if (match[9] !== undefined) {
      nodes.push(<em key={k++}>{renderInline(match[9], depth + 1)}</em>);
    } else {
      nodes.push(token);
    }

    last = match.index + token.length;
  }

  if (last < text.length) {
    nodes.push(<MentionText key={k++} text={text.slice(last)} />);
  }
  return nodes;
}

type CellAlign = 'left' | 'center' | 'right' | undefined;

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '`' && trimmed[i - 1] !== '\\') {
      inCode = !inCode;
      cur += ch;
    } else if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i++;
    } else if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableDelimiter(line: string, expectedCols: number): CellAlign[] | null {
  if (!line.includes('|') || !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length < 1 || cells.length !== expectedCols) return null;
  const aligns: CellAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined);
  }
  return aligns;
}

function isTableStart(lines: string[], idx: number): { headers: string[]; aligns: CellAlign[] } | null {
  if (idx + 1 >= lines.length) return null;
  const headerLine = lines[idx]!;
  const delimLine = lines[idx + 1]!;
  if (!headerLine.includes('|') || !delimLine.includes('|')) return null;
  const headers = splitTableRow(headerLine);
  if (headers.length < 1) return null;
  const aligns = parseTableDelimiter(delimLine, headers.length);
  if (!aligns) return null;
  return { headers, aligns };
}

function isHorizontalRule(line: string): boolean {
  return /^\s*(?:-\s*-\s*-[-\s]*|\*\s*\*\s*\*[\*\s]*|_\s*_\s*_[_\s]*)$/.test(line);
}

function isFenceLine(line: string): { marker: '`' | '~'; count: number; info: string } | null {
  const m = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!m || !m[1]) return null;
  const fence = m[1];
  const marker = fence[0] as '`' | '~';
  if (marker === '`' && (m[2] ?? '').includes('`')) return null;
  return { marker, count: fence.length, info: (m[2] ?? '').trim() };
}

function isClosingFence(line: string, marker: '`' | '~', minCount: number): boolean {
  const re = marker === '`' ? new RegExp(`^\\s*\`{${minCount},}\\s*$`) : new RegExp(`^\\s*~{${minCount},}\\s*$`);
  return re.test(line);
}

function isBlockquoteLine(line: string): boolean {
  return /^\s*>\s?/.test(line);
}

function stripBlockquotePrefix(line: string): string {
  return line.replace(/^\s*>\s?/, '');
}

interface ParsedListLine {
  indent: number;
  ordered: boolean;
  startNum?: number;
  taskChecked?: boolean;
  content: string;
}

function parseListLine(line: string): ParsedListLine | null {
  if (isHorizontalRule(line)) return null;
  const expanded = line.replace(/^\t+/, (tabs) => '  '.repeat(tabs.length));
  const ulMatch = expanded.match(/^(\s*)[-*+•]\s+(.*)$/);
  if (ulMatch) {
    const indent = (ulMatch[1] ?? '').length;
    let content = ulMatch[2] ?? '';
    let taskChecked: boolean | undefined;
    const taskMatch = content.match(/^\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      taskChecked = taskMatch[1]!.toLowerCase() === 'x';
      content = taskMatch[2] ?? '';
    }
    return { indent, ordered: false, taskChecked, content };
  }
  const olMatch = expanded.match(/^(\s*)(\d+)\.\s+(.*)$/);
  if (olMatch) {
    const indent = (olMatch[1] ?? '').length;
    const startNum = Number.parseInt(olMatch[2]!, 10);
    let content = olMatch[3] ?? '';
    let taskChecked: boolean | undefined;
    const taskMatch = content.match(/^\[([ xX])\]\s+(.*)$/);
    if (taskMatch) {
      taskChecked = taskMatch[1]!.toLowerCase() === 'x';
      content = taskMatch[2] ?? '';
    }
    return { indent, ordered: true, startNum, taskChecked, content };
  }
  return null;
}

function renderListTree(
  items: ParsedListLine[],
  startIndex: number,
  baseIndent: number,
  ordered: boolean,
  keySeed: string,
): { node: React.ReactNode; nextIndex: number } {
  const children: React.ReactNode[] = [];
  let i = startIndex;
  const firstStart = ordered ? items[startIndex]?.startNum : undefined;

  while (i < items.length) {
    const cur = items[i]!;
    if (cur.indent < baseIndent) break;
    if (cur.indent === baseIndent && cur.ordered !== ordered) break;

    if (cur.indent > baseIndent) {
      // Orphan indented list without parent item; render nested directly
      const nested = renderListTree(items, i, cur.indent, cur.ordered, `${keySeed}-n${i}`);
      children.push(<li key={`orphan-${i}`}>{nested.node}</li>);
      i = nested.nextIndex;
      continue;
    }

    const nestedNodes: React.ReactNode[] = [];
    let j = i + 1;
    while (j < items.length && items[j]!.indent > baseIndent) {
      const sub = items[j]!;
      const nested = renderListTree(items, j, sub.indent, sub.ordered, `${keySeed}-s${j}`);
      nestedNodes.push(nested.node);
      j = nested.nextIndex;
    }

    const isTask = cur.taskChecked !== undefined;
    children.push(
      <li
        key={i}
        className={isTask ? `md-task-item${cur.taskChecked ? ' is-checked' : ''}` : undefined}
        style={isTask ? { listStyle: 'none', marginLeft: -14 } : undefined}
      >
        {isTask && (
          <input
            type="checkbox"
            className="md-task-checkbox"
            checked={cur.taskChecked}
            readOnly
            disabled
            aria-label={cur.taskChecked ? '已完成' : '未完成'}
            style={{ marginRight: 6, verticalAlign: 'middle', accentColor: 'var(--accent)' }}
          />
        )}
        <span>{renderInline(cur.content)}</span>
        {nestedNodes}
      </li>,
    );
    i = j;
  }

  const Tag = ordered ? 'ol' : 'ul';
  const listProps = ordered && firstStart && firstStart !== 1 ? { start: firstStart } : {};
  return {
    node: (
      <Tag key={keySeed} {...listProps}>
        {children}
      </Tag>
    ),
    nextIndex: i,
  };
}

function renderBlocks(lines: string[], streaming: boolean, depth = 0): React.ReactNode[] {
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Fenced code block (``` or ~~~)
    const fence = isFenceLine(line);
    if (fence) {
      const language = fence.info.split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        if (isClosingFence(lines[i]!, fence.marker, fence.count)) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]!);
        i++;
      }
      blocks.push(
        <CodeBlock
          key={key++}
          text={codeLines.join('\n')}
          language={language}
          streaming={streaming && !closed}
        />,
      );
      continue;
    }

    // 2. Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    // 4. ATX Heading (h1 ~ h6)
    const heading = line.match(/^\s*(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    if (heading && heading[1] && heading[2]) {
      const level = heading[1].length;
      const content = renderInline(heading[2]);
      if (level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else if (level === 4) blocks.push(<h4 key={key++}>{content}</h4>);
      else if (level === 5) blocks.push(<h5 key={key++}>{content}</h5>);
      else blocks.push(<h6 key={key++}>{content}</h6>);
      i++;
      continue;
    }

    // 5. GFM Table
    const tableHead = isTableStart(lines, i);
    if (tableHead) {
      const { headers, aligns } = tableHead;
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() &&
        lines[i]!.includes('|') &&
        !isFenceLine(lines[i]!) &&
        !isBlockquoteLine(lines[i]!)
      ) {
        const cells = splitTableRow(lines[i]!);
        const normalized = headers.map((_, colIdx) => cells[colIdx] ?? '');
        rows.push(normalized);
        i++;
      }
      blocks.push(
        <div key={key++} className="md-table-wrap" style={{ overflowX: 'auto', maxWidth: '100%' }}>
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, colIdx) => (
                  <th
                    key={colIdx}
                    style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}
                  >
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            {rows.length > 0 && (
              <tbody>
                {rows.map((row, rowIdx) => (
                  <tr key={rowIdx}>
                    {row.map((cell, colIdx) => (
                      <td
                        key={colIdx}
                        style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}
                      >
                        {renderInline(cell)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            )}
          </table>
        </div>,
      );
      continue;
    }

    // 6. Blockquote (supports multiline & nested Markdown up to depth 4)
    if (isBlockquoteLine(line)) {
      const innerLines: string[] = [];
      while (i < lines.length && isBlockquoteLine(lines[i]!)) {
        innerLines.push(stripBlockquotePrefix(lines[i]!));
        i++;
      }
      blocks.push(
        <blockquote key={key++}>
          {depth < 4
            ? renderBlocks(innerLines, streaming && i >= lines.length, depth + 1)
            : renderInline(innerLines.join('\n'))}
        </blockquote>,
      );
      continue;
    }

    // 7. Unordered / Ordered / Task List (supports nested indentation)
    const firstListItem = parseListLine(line);
    if (firstListItem) {
      const parsedItems: ParsedListLine[] = [];
      while (i < lines.length) {
        const parsed = parseListLine(lines[i]!);
        if (parsed) {
          parsedItems.push(parsed);
          i++;
          continue;
        }
        // Allow single blank line between list items if next non-empty line continues the list
        if (
          !lines[i]!.trim() &&
          i + 1 < lines.length &&
          parseListLine(lines[i + 1]!) !== null
        ) {
          i++;
          continue;
        }
        break;
      }
      let cursor = 0;
      while (cursor < parsedItems.length) {
        const head = parsedItems[cursor]!;
        const tree = renderListTree(
          parsedItems,
          cursor,
          head.indent,
          head.ordered,
          `list-${key++}`,
        );
        blocks.push(tree.node);
        cursor = tree.nextIndex;
      }
      continue;
    }

    // 8. Paragraph (coalesce contiguous plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !isFenceLine(lines[i]!) &&
      !isHorizontalRule(lines[i]!) &&
      !isBlockquoteLine(lines[i]!) &&
      !/^\s*#{1,6}\s+/.test(lines[i]!) &&
      !isTableStart(lines, i) &&
      !parseListLine(lines[i]!)
    ) {
      para.push(lines[i]!);
      i++;
    }
    if (para.length > 0) {
      blocks.push(<p key={key++}>{renderInline(para.join('\n'))}</p>);
    } else {
      // Safety progress guard
      blocks.push(<p key={key++}>{renderInline(lines[i]!)}</p>);
      i++;
    }
  }

  return blocks;
}

/** Blank lines seal blocks except inside a fence. Stable blocks memoize independently of the live tail. */
export function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let fence: ReturnType<typeof isFenceLine> = null;
  let pending: string[] = [];
  for (const line of lines) {
    pending.push(line);
    if (fence) {
      if (isClosingFence(line, fence.marker, fence.count)) fence = null;
    } else {
      fence = isFenceLine(line);
      if (!fence && !line.trim()) { blocks.push(pending.join('\n')); pending = []; }
    }
  }
  if (pending.length) blocks.push(pending.join('\n'));
  return blocks;
}
const MarkdownBlock = memo(function MarkdownBlock({ text, streaming }: { text: string; streaming: boolean }) {
  return <>{renderBlocks(text.split('\n'), streaming, 0)}</>;
});

/** Shared safe GFM subset with independently frozen blocks and a plain-code streaming tail. */
export const MarkdownText = memo(function MarkdownText({
  text,
  streaming = false,
  mentions,
}: {
  text: string;
  streaming?: boolean;
  /** Member identity directory used to render `@mention` tokens as avatar chips. */
  mentions?: MemberIdentity[];
}) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  const body = (
    <div className="md">{blocks.map((block, index) =>
      <MarkdownBlock key={index} text={block} streaming={streaming && index === blocks.length - 1} />,
    )}</div>
  );
  return mentions?.length ? <IdentityScope identities={mentions}>{body}</IdentityScope> : body;
});
