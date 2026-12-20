import React, { memo, useState } from 'react';
import { Icon } from './Icons';

function CodeFence({ text, language }: { text: string; language: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard may be unavailable */
    }
  }

  return (
    <div className="md-code">
      <div className="md-code-head">
        <span>{language || 'code'}</span>
        <button type="button" onClick={() => void copy()} aria-label="复制代码">
          <Icon name={copied ? 'check' : 'copy'} className="ico-xs" />
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre><code>{text}</code></pre>
    </div>
  );
}

function isSafeExternalUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function renderInline(text: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const regex = /(`[^`\n]+`|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*(?!\s)[^*\n]+(?<!\s)\*|_(?!\s)[^_\n]+(?<!\s)_)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let key = 0;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const token = match[0];
    if (token.startsWith('`')) {
      nodes.push(<code key={key++}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith('[') && match[2] !== undefined && match[3] !== undefined) {
      const linkLabel = match[2];
      const href = match[3];
      if (isSafeExternalUrl(href)) {
        nodes.push(
          <a
            key={key++}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
            onClick={e => e.stopPropagation()}
          >
            {renderInline(linkLabel)}
          </a>,
        );
      } else {
        nodes.push(<span key={key++}>{linkLabel}</span>);
      }
    } else if (token.startsWith('**')) {
      nodes.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('~~')) {
      nodes.push(<del key={key++}>{renderInline(token.slice(2, -2))}</del>);
    } else if (token.startsWith('*') || token.startsWith('_')) {
      nodes.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    }
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

type TableAlign = 'left' | 'center' | 'right' | undefined;

function splitTableRow(rawLine: string): string[] {
  let trimmed = rawLine.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let buf = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      buf += '|';
      i++;
      continue;
    }
    if (ch === '|') {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function parseTableSeparator(rawLine: string, expectedCols: number): TableAlign[] | null {
  if (!rawLine.includes('|')) return null;
  const cells = splitTableRow(rawLine);
  if (cells.length === 0 || (expectedCols > 0 && cells.length !== expectedCols)) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : undefined);
  }
  return aligns;
}

function isTableStart(lines: string[], idx: number): { headers: string[]; aligns: TableAlign[] } | null {
  if (idx + 1 >= lines.length) return null;
  const headLine = lines[idx]!;
  const sepLine = lines[idx + 1]!;
  if (!headLine.includes('|') || !sepLine.includes('|')) return null;
  const headers = splitTableRow(headLine);
  if (headers.length < 1 || headers.every(h => !h)) return null;
  const aligns = parseTableSeparator(sepLine, headers.length);
  if (!aligns) return null;
  return { headers, aligns };
}

export const MarkdownText = memo(function MarkdownText({ text }: { text: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    if (line.trimStart().startsWith('```')) {
      const language = line.trim().slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trimStart().startsWith('```')) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(<CodeFence key={key++} text={codeLines.join('\n')} language={language} />);
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push(<hr key={key++} className="md-hr" />);
      i++;
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.+)$/);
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

    const tableMeta = isTableStart(lines, i);
    if (tableMeta) {
      const { headers, aligns } = tableMeta;
      i += 2;
      const bodyRows: string[][] = [];
      while (
        i < lines.length
        && lines[i]!.trim()
        && lines[i]!.includes('|')
        && !lines[i]!.trimStart().startsWith('```')
      ) {
        const rowCells = splitTableRow(lines[i]!);
        bodyRows.push(rowCells);
        i++;
      }
      blocks.push(
        <div key={key++} className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {headers.map((h, colIdx) => (
                  <th key={colIdx} style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}>
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            {bodyRows.length > 0 && (
              <tbody>
                {bodyRows.map((row, rowIdx) => (
                  <tr key={rowIdx}>
                    {headers.map((_, colIdx) => (
                      <td key={colIdx} style={aligns[colIdx] ? { textAlign: aligns[colIdx] } : undefined}>
                        {renderInline(row[colIdx] ?? '')}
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

    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(<blockquote key={key++}>{renderInline(quoteLines.join('\n'))}</blockquote>);
      continue;
    }

    if (/^\s*[-*•]\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      let hasTasks = false;
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        const rawBody = lines[i]!.replace(/^\s*[-*•]\s+/, '');
        const taskMatch = rawBody.match(/^\[([ xX])\]\s+([\s\S]*)$/);
        if (taskMatch) {
          hasTasks = true;
          const checked = taskMatch[1]!.toLowerCase() === 'x';
          items.push(
            <li key={items.length} className={`md-task-item ${checked ? 'is-checked' : ''}`}>
              <input type="checkbox" checked={checked} readOnly tabIndex={-1} aria-hidden="true" />
              <span>{renderInline(taskMatch[2] ?? '')}</span>
            </li>,
          );
        } else {
          items.push(<li key={items.length}>{renderInline(rawBody)}</li>);
        }
        i++;
      }
      blocks.push(<ul key={key++} className={hasTasks ? 'md-task-list' : undefined}>{items}</ul>);
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: React.ReactNode[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(<li key={items.length}>{renderInline(lines[i]!.replace(/^\s*\d+\.\s+/, ''))}</li>);
        i++;
      }
      blocks.push(<ol key={key++}>{items}</ol>);
      continue;
    }

    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !lines[i]!.trimStart().startsWith('```') &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^#{1,6}\s+/.test(lines[i]!) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]!) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !isTableStart(lines, i)
    ) {
      para.push(lines[i]!);
      i++;
    }
    blocks.push(<p key={key++}>{renderInline(para.join('\n'))}</p>);
  }

  return <div className="md">{blocks}</div>;
});
