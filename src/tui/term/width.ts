const ANSI_RE = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'grapheme' });

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function codePointWidth(cp: number): number {
  if (cp <= 0x1f || (cp >= 0x7f && cp <= 0x9f)) return 0;
  if (
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0x1ab0 && cp <= 0x1aff) ||
    (cp >= 0x1dc0 && cp <= 0x1dff) ||
    (cp >= 0x20d0 && cp <= 0x20ff) ||
    cp === 0x200b || cp === 0x200c || cp === 0x200d ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xfe20 && cp <= 0xfe2f)
  ) {
    return 0;
  }
  if (
    cp >= 0x1100 && (
      cp <= 0x115f ||
      cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0x3247 && cp !== 0x303f) ||
      (cp >= 0x3250 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0xa4c6) ||
      (cp >= 0xa960 && cp <= 0xa97c) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe19) ||
      (cp >= 0xfe30 && cp <= 0xfe6b) ||
      (cp >= 0xff01 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )
  ) {
    return 2;
  }
  return 1;
}

export function graphemeWidth(cluster: string): number {
  if (!cluster) return 0;
  if (cluster.length === 1) {
    const c = cluster.charCodeAt(0);
    if (c >= 0x20 && c <= 0x7e) return 1;
  }
  if (cluster.includes('\ufe0f') && cluster.codePointAt(0)! >= 0x2600) return 2;
  let w = 0;
  for (const ch of cluster) {
    w += codePointWidth(ch.codePointAt(0)!);
  }
  return Math.min(2, w);
}

export function splitGraphemes(text: string): string[] {
  const out: string[] = [];
  for (const seg of segmenter.segment(text)) out.push(seg.segment);
  return out;
}

export function visWidth(text: string): number {
  const plain = text.includes('\x1b') ? stripAnsi(text) : text;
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

function tokenizeAnsi(text: string): Token[] {
  const tokens: Token[] = [];
  let last = 0;
  ANSI_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  const pushPlain = (chunk: string) => {
    for (const seg of segmenter.segment(chunk)) {
      tokens.push({ ansi: false, value: seg.segment, width: graphemeWidth(seg.segment) });
    }
  };
  while ((match = ANSI_RE.exec(text)) !== null) {
    if (match.index > last) pushPlain(text.slice(last, match.index));
    tokens.push({ ansi: true, value: match[0], width: 0 });
    last = match.index + match[0].length;
  }
  if (last < text.length) pushPlain(text.slice(last));
  return tokens;
}

export function truncateAnsi(text: string, maxCols: number, ellipsis = '…'): string {
  if (maxCols <= 0) return '';
  const clean = text.replace(/[\r\n\t]/g, ' ');
  const w = visWidth(clean);
  if (w <= maxCols) return clean;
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
        activeAnsi = tok.value === '\x1b[0m' ? '' : activeAnsi + tok.value;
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
