import type { Styler } from '../term/ansi.js';
import { visWidth, wrapAnsi } from '../term/width.js';

function styleInlineMarkdown(line: string, st: Styler, baseRole?: 'waiting' | 'done' | 'brand' | 'text'): string {
  const applyBase = (s: string) => {
    if (!s) return '';
    return baseRole && baseRole !== 'text' && baseRole !== 'brand' ? st.fg(baseRole, s) : s;
  };
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      const end = line.indexOf('`', i + 1);
      if (end > i + 1) {
        out += st.fg('brand', line.slice(i, end + 1));
        i = end + 1;
        continue;
      }
    }
    if (line.startsWith('**', i)) {
      const end = line.indexOf('**', i + 2);
      if (end > i + 2) {
        out += st.bold(line.slice(i + 2, end), baseRole === 'waiting' || baseRole === 'done' ? baseRole : 'text');
        i = end + 2;
        continue;
      }
    }
    let nextSpecial = line.length;
    const nextTick = line.indexOf('`', i + 1);
    const nextBold = line.indexOf('**', i + 1);
    if (nextTick >= 0 && nextTick < nextSpecial) nextSpecial = nextTick;
    if (nextBold >= 0 && nextBold < nextSpecial) nextSpecial = nextBold;
    out += applyBase(line.slice(i, nextSpecial));
    i = nextSpecial;
  }
  return out;
}

/**
 * Dependency-free terminal Markdown renderer for messages to the user, `ask`, and `notify` blocks.
 * Handles fenced code blocks, headings, blockquotes, lists, inline `code` and **bold** with CJK-accurate wrapping.
 */
export function renderMarkdownLines(
  text: string,
  width: number,
  st: Styler,
  baseRole: 'waiting' | 'done' | 'brand' | 'text' = 'text',
): string[] {
  const maxW = Math.max(16, width);
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceLang = '';

  for (const raw of rawLines) {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        inFence = true;
        fenceLang = trimmed.slice(3).trim();
        const header = fenceLang ? `┌─ ${fenceLang} ` : '┌──';
        out.push(st.dim(header + '─'.repeat(Math.max(0, Math.min(24, maxW - visWidth(header))))));
      } else {
        inFence = false;
        fenceLang = '';
        out.push(st.dim('└──' + '─'.repeat(Math.min(24, Math.max(0, maxW - 3)))));
      }
      continue;
    }

    if (inFence) {
      const codePrefix = st.dim('│ ');
      const wrapped = wrapAnsi(raw || ' ', Math.max(8, maxW - 2));
      for (const l of wrapped) out.push(`${codePrefix}${st.fg('muted', l)}`);
      continue;
    }

    if (!trimmed) {
      out.push('');
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const title = styleInlineMarkdown(heading[2]!, st, 'text');
      for (const l of wrapAnsi(title, maxW)) {
        out.push(st.bold(l, heading[1]!.length === 1 ? 'brand' : 'text'));
      }
      continue;
    }

    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push(st.dim('─'.repeat(Math.min(40, maxW))));
      continue;
    }

    if (trimmed.startsWith('> ')) {
      const quoteBody = styleInlineMarkdown(trimmed.slice(2), st, baseRole);
      for (const l of wrapAnsi(quoteBody, Math.max(8, maxW - 2))) {
        out.push(`${st.dim('▏ ')}${st.muted(l)}`);
      }
      continue;
    }

    const bullet = raw.match(/^(\s*)([-*+]|\d+\.)\s+(.+)$/);
    if (bullet) {
      const indent = ' '.repeat(Math.min(6, bullet[1]!.length));
      const marker = bullet[2]!.endsWith('.') ? `${bullet[2]} ` : '• ';
      const prefix = `${indent}${st.fg('brand', marker)}`;
      const contIndent = ' '.repeat(visWidth(`${indent}${marker}`));
      const itemBody = styleInlineMarkdown(bullet[3]!, st, baseRole);
      const wrapped = wrapAnsi(itemBody, Math.max(8, maxW - visWidth(contIndent)));
      wrapped.forEach((l, idx) => {
        out.push(idx === 0 ? `${prefix}${l}` : `${contIndent}${l}`);
      });
      continue;
    }

    const styled = styleInlineMarkdown(raw, st, baseRole);
    out.push(...wrapAnsi(styled, maxW));
  }

  return out.length ? out : [''];
}
