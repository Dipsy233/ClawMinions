const ANSI_RE = /\x1b(?:\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|\[[\x30-\x3f]*[\x20-\x2f]*$|\][^\x07\x1b]*(?:\x07|\x1b\\|$)|[PX^_][^\x1b]*(?:\x1b\\|$)|[@-Z\\-_]|$)/g;
const MARK_OR_IGNORABLE_RE = /[\p{Mark}\p{Default_Ignorable_Code_Point}]/u;
const EMOJI_PRES_RE = /\p{Emoji_Presentation}/u;
const EMOJI_BASE_RE = /\p{Emoji}/u;
const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

function isAsciiPrintable(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20 || c > 0x7e) return false;
  }
  return true;
}

export function stripAnsi(text: string): string {
  return text.includes('\x1b') ? text.replace(ANSI_RE, '') : text;
}

function isZeroWidthCodePoint(cp: number): boolean {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return true;
  if (cp >= 0x20 && cp <= 0x7e) return false;
  // Skin-tone modifiers take 2 columns standalone; merged inside an emoji grapheme cluster.
  if (cp >= 0x1f3fb && cp <= 0x1f3ff) return false;
  if (
    cp === 0x200b ||
    cp === 0x200c ||
    cp === 0x200d ||
    cp === 0xfeff ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0020 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  ) {
    return true;
  }
  return MARK_OR_IGNORABLE_RE.test(String.fromCodePoint(cp));
}

function isEastAsianWide(cp: number): boolean {
  return (
    cp >= 0x1100 && (
      cp <= 0x115f || // Hangul Jamo
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) || // CJK Radicals, Symbols, Hiragana, Katakana, Bopomofo, Enclosed
      (cp >= 0x3250 && cp <= 0x4dbf) || // Enclosed CJK, CJK Unified Ideographs Ext A
      (cp >= 0x4e00 && cp <= 0xa4c6) || // CJK Unified Ideographs, Yi
      (cp >= 0xa960 && cp <= 0xa97c) || // Hangul Jamo Extended-A
      (cp >= 0xac00 && cp <= 0xd7a3) || // Hangul Syllables
      (cp >= 0xf900 && cp <= 0xfaff) || // CJK Compatibility Ideographs
      (cp >= 0xfe10 && cp <= 0xfe19) || // Vertical Forms
      (cp >= 0xfe30 && cp <= 0xfe6b) || // CJK Compatibility Forms & Small Form Variants
      (cp >= 0xff01 && cp <= 0xff60) || // Fullwidth ASCII variants (excludes Halfwidth Katakana FF61..FFDC)
      (cp >= 0xffe0 && cp <= 0xffe6) || // Fullwidth symbol variants
      (cp >= 0x16fe0 && cp <= 0x16fe4) || // Ideographic Symbols and Punctuation
      (cp >= 0x16ff0 && cp <= 0x16ff1) ||
      (cp >= 0x17000 && cp <= 0x187f7) || // Tangut
      (cp >= 0x18800 && cp <= 0x18cd5) || // Tangut Components / Khitan Small Script
      (cp >= 0x18d00 && cp <= 0x18d08) || // Tangut Supplement
      (cp >= 0x1aff0 && cp <= 0x1aff3) || // Kana Extended-B
      (cp >= 0x1aff5 && cp <= 0x1affb) ||
      (cp >= 0x1affd && cp <= 0x1affe) ||
      (cp >= 0x1b000 && cp <= 0x1b122) || // Kana Supplement & Extended-A
      cp === 0x1b132 ||
      (cp >= 0x1b150 && cp <= 0x1b152) || // Small Kana Extension
      cp === 0x1b155 ||
      (cp >= 0x1b164 && cp <= 0x1b167) ||
      (cp >= 0x1b170 && cp <= 0x1b2fb) || // Nushu
      (cp >= 0x20000 && cp <= 0x2fffd) || // CJK Unified Ideographs Ext B..F & Compat Supplement
      (cp >= 0x30000 && cp <= 0x3fffd)    // CJK Unified Ideographs Ext G..I
    )
  );
}

function codePointWidth(cp: number): number {
  if (cp >= 0x20 && cp <= 0x7e) return 1;
  if (isZeroWidthCodePoint(cp)) return 0;
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2; // Regional Indicator
  if (isEastAsianWide(cp)) return 2;
  if (EMOJI_PRES_RE.test(String.fromCodePoint(cp))) return 2;
  return 1;
}

export function graphemeWidth(cluster: string): number {
  if (!cluster) return 0;
  if (cluster.length === 1) {
    const c = cluster.charCodeAt(0);
    if (c >= 0x20 && c <= 0x7e) return 1;
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f)) return 0;
  }

  const firstCp = cluster.codePointAt(0)!;
  // Regional Indicator flag pair (or standalone regional indicator)
  if (firstCp >= 0x1f1e6 && firstCp <= 0x1f1ff) return 2;
  // Keycap sequence: [0-9#*] + optional FE0F + U+20E3
  if (cluster.includes('\u20e3') && (firstCp === 0x23 || firstCp === 0x2a || (firstCp >= 0x30 && firstCp <= 0x39))) {
    return 2;
  }

  const hasVs15 = cluster.includes('\ufe0e');
  const hasVs16 = cluster.includes('\ufe0f');

  // Text presentation selector VS15 forces narrow 1-column rendering on text-capable emoji (unless ZWJ sequence)
  if (hasVs15 && !hasVs16 && !cluster.includes('\u200d') && !isEastAsianWide(firstCp)) {
    return 1;
  }
  // Emoji presentation selector VS16 widens Emoji-property bases (e.g. ❤️, ⚠️, ✈️, ☺️) to 2 columns
  if (hasVs16 && EMOJI_BASE_RE.test(String.fromCodePoint(firstCp))) {
    return 2;
  }

  let width = 0;
  let afterZwj = false;
  for (const ch of cluster) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x200d) {
      afterZwj = true;
      continue;
    }
    if (afterZwj) {
      // Components joined via ZWJ fuse into the leading emoji glyph rather than adding extra columns;
      // still let a wide/emoji continuation promote a narrow lead to width 2 if needed.
      if (!isZeroWidthCodePoint(cp)) {
        if (codePointWidth(cp) === 2) width = Math.max(width, 2);
        afterZwj = false;
      }
      continue;
    }
    // Skin-tone modifier attached to an earlier base modifies that glyph in place
    if (width > 0 && cp >= 0x1f3fb && cp <= 0x1f3ff) {
      width = 2;
      continue;
    }
    width += codePointWidth(cp);
  }
  return Math.min(2, width);
}

export function splitGraphemes(text: string): string[] {
  if (!text) return [];
  if (isAsciiPrintable(text)) return text.split('');
  const out: string[] = [];
  for (const seg of segmenter.segment(text)) out.push(seg.segment);
  return out;
}

export function visWidth(text: string): number {
  if (!text) return 0;
  if (isAsciiPrintable(text)) return text.length;
  const plain = text.includes('\x1b') ? stripAnsi(text) : text;
  if (!plain) return 0;
  if (isAsciiPrintable(plain)) return plain.length;
  let total = 0;
  for (const seg of segmenter.segment(plain)) {
    total += graphemeWidth(seg.segment);
  }
  return total;
}

interface Token {
  ansi: boolean;
  value: string;
  width: number;
}

function isClosedAnsi(seq: string): boolean {
  if (seq.length < 2) return false;
  const kind = seq[1];
  if (kind === '[') {
    const last = seq.charCodeAt(seq.length - 1);
    return seq.length >= 3 && last >= 0x40 && last <= 0x7e;
  }
  if (kind === ']') {
    return seq.endsWith('\x07') || seq.endsWith('\x1b\\');
  }
  if (kind === 'P' || kind === 'X' || kind === '^' || kind === '_') {
    return seq.endsWith('\x1b\\');
  }
  return true;
}

function tokenizeAnsi(text: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  ANSI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  const pushPlain = (chunk: string) => {
    if (isAsciiPrintable(chunk)) {
      for (let i = 0; i < chunk.length; i++) {
        tokens.push({ ansi: false, value: chunk[i]!, width: 1 });
      }
      return;
    }
    for (const seg of segmenter.segment(chunk)) {
      tokens.push({ ansi: false, value: seg.segment, width: graphemeWidth(seg.segment) });
    }
  };
  while ((match = ANSI_RE.exec(text)) !== null) {
    if (match.index > last) pushPlain(text.slice(last, match.index));
    // Drop trailing unclosed escape fragments so truncated/wrapped lines cannot corrupt subsequent terminal output.
    if (isClosedAnsi(match[0])) {
      tokens.push({ ansi: true, value: match[0], width: 0 });
    }
    last = match.index + match[0].length;
    if (match[0].length === 0) ANSI_RE.lastIndex++;
  }
  if (last < text.length) pushPlain(text.slice(last));
  return tokens;
}

export function truncateAnsi(text: string, maxCols: number, ellipsis = '…'): string {
  if (maxCols <= 0 || !text) return '';
  const clean = text.replace(/[\r\n\t]/g, ' ');
  if (isAsciiPrintable(clean)) {
    if (clean.length <= maxCols) return clean;
    const ellW = isAsciiPrintable(ellipsis) ? ellipsis.length : visWidth(ellipsis);
    if (ellW > maxCols) return '';
    return clean.slice(0, Math.max(0, maxCols - ellW)) + ellipsis;
  }
  const hasEsc = clean.includes('\x1b');
  const w = visWidth(clean);
  if (w <= maxCols) {
    if (!hasEsc) return clean;
    // Sanitize any dangling unclosed escape sequence at the end even when no visual truncation is needed.
    const tokens = tokenizeAnsi(clean);
    let out = '';
    let activeSgr = false;
    for (const tok of tokens) {
      out += tok.value;
      if (tok.ansi) {
        if (tok.value === '\x1b[0m' || tok.value === '\x1b[m') activeSgr = false;
        else if (tok.value.startsWith('\x1b[') && tok.value.endsWith('m')) activeSgr = true;
      }
    }
    return activeSgr ? `${out}\x1b[0m` : out;
  }
  const ellW = visWidth(ellipsis);
  const limit = Math.max(0, maxCols - ellW);
  const tokens = tokenizeAnsi(clean);
  let cols = 0;
  let out = '';
  let sawAnsi = false;
  for (const tok of tokens) {
    if (tok.ansi) {
      out += tok.value;
      sawAnsi = true;
      continue;
    }
    if (cols + tok.width > limit) break;
    out += tok.value;
    cols += tok.width;
  }
  return `${out}${sawAnsi ? '\x1b[0m' : ''}${cols + ellW <= maxCols ? ellipsis : ''}`;
}

export function padRight(text: string, width: number): string {
  if (width <= 0) return '';
  const clipped = truncateAnsi(text, width);
  const pad = width - visWidth(clipped);
  return pad > 0 ? clipped + ' '.repeat(pad) : clipped;
}

export function padLeft(text: string, width: number): string {
  if (width <= 0) return '';
  const clipped = truncateAnsi(text, width);
  const pad = width - visWidth(clipped);
  return pad > 0 ? ' '.repeat(pad) + clipped : clipped;
}

export function wrapAnsi(text: string, width: number, contPrefix = ''): string[] {
  const safeWidth = Math.max(4, width);
  const prefixW = visWidth(contPrefix);
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\t/g, '  ').split('\n');
  const out: string[] = [];

  for (const raw of rawLines) {
    if (!raw) {
      out.push('');
      continue;
    }
    const tokens = tokenizeAnsi(raw);
    let line = '';
    let cols = 0;
    let activeAnsi = '';
    let isContinuation = false;

    for (const tok of tokens) {
      if (tok.ansi) {
        line += tok.value;
        activeAnsi = (tok.value === '\x1b[0m' || tok.value === '\x1b[m') ? '' : activeAnsi + tok.value;
        continue;
      }
      const limit = isContinuation ? Math.max(2, safeWidth - prefixW) : safeWidth;
      if (cols + tok.width > limit && cols > 0) {
        out.push((isContinuation ? contPrefix : '') + line + (activeAnsi ? '\x1b[0m' : ''));
        isContinuation = true;
        line = activeAnsi + tok.value;
        cols = tok.width;
      } else {
        line += tok.value;
        cols += tok.width;
      }
    }
    out.push((isContinuation ? contPrefix : '') + line + (activeAnsi ? '\x1b[0m' : ''));
  }
  return out;
}

export function joinColumns(
  left: readonly string[],
  leftWidth: number,
  divider: string,
  right: readonly string[],
  rightWidth: number,
  height: number,
): string[] {
  const rows: string[] = [];
  for (let i = 0; i < height; i++) {
    const l = padRight(left[i] ?? '', leftWidth);
    const r = truncateAnsi(right[i] ?? '', rightWidth);
    rows.push(`${l}${divider}${r}`);
  }
  return rows;
}
