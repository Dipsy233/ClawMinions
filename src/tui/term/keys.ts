import { graphemeWidth, splitGraphemes, truncateAnsi, visWidth } from './width.js';

export type KeyEvent =
  | { kind: 'up' | 'down' | 'left' | 'right' | 'pageUp' | 'pageDown' | 'home' | 'end' | 'tab' | 'shiftTab' | 'enter' | 'newline' | 'backspace' | 'delete' | 'escape' }
  | { kind: 'ctrl'; key: string }
  | { kind: 'alt'; key: string }
  | { kind: 'text'; text: string; pasted?: boolean };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export class KeyParser {
  private pasting = false;
  private pasteBuf = '';
  private pending = '';
  private escapeTimer?: NodeJS.Timeout;

  /** A lone ESC can also be the first byte of a terminal sequence. */
  dispatch(chunk: string, emit: (events: KeyEvent[]) => void): void {
    clearTimeout(this.escapeTimer);
    const events = this.feed(chunk);
    if (!this.pasting && this.pending === '\x1b') {
      this.escapeTimer = setTimeout(() => {
        this.pending = '';
        emit([{ kind: 'escape' }]);
      }, 30);
    }
    if (events.length) emit(events);
  }

  dispose(): void {
    clearTimeout(this.escapeTimer);
  }

  feed(chunk: string): KeyEvent[] {
    const events: KeyEvent[] = [];
    let rest = this.pending + chunk;
    this.pending = '';

    while (rest.length > 0) {
      if (this.pasting) {
        const endIdx = rest.indexOf(PASTE_END);
        if (endIdx < 0) {
          // Retain only a possible split terminator, not the entire paste.
          const esc = rest.lastIndexOf('\x1b');
          if (esc >= 0 && PASTE_END.startsWith(rest.slice(esc))) this.pending = rest.slice(esc);
          this.pasteBuf += rest.slice(0, rest.length - this.pending.length);
          break;
        }
        this.pasteBuf += rest.slice(0, endIdx);
        this.pasting = false;
        const clean = this.pasteBuf.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        this.pasteBuf = '';
        if (clean) events.push({ kind: 'text', text: clean, pasted: true });
        rest = rest.slice(endIdx + PASTE_END.length);
        continue;
      }

      const startIdx = rest.indexOf(PASTE_START);
      if (startIdx === 0) {
        this.pasting = true;
        rest = rest.slice(PASTE_START.length);
        continue;
      }
      if (startIdx > 0) {
        events.push(...this.parseNormal(rest.slice(0, startIdx)));
        rest = rest.slice(startIdx);
        continue;
      }

      // Incomplete CSI (including paste start), SS3, or Alt-key prefix.
      this.pending = rest.match(/\x1b(?:\[[0-9;?]*|O)?$/)?.[0] ?? '';
      events.push(...this.parseNormal(rest.slice(0, rest.length - this.pending.length)));
      break;
    }

    return events;
  }

  private parseNormal(input: string): KeyEvent[] {
    const out: KeyEvent[] = [];
    let i = 0;
    while (i < input.length) {
      const ch = input[i]!;
      const code = ch.charCodeAt(0);

      if (ch === '\x1b') {
        const seq = input.slice(i);
        // Alt+Enter or Shift+Enter (Kitty CSI u / xterm modifyOtherKeys) inserts a newline without submitting
        if (seq.startsWith('\x1b\r') || seq.startsWith('\x1b\n')) { out.push({ kind: 'newline' }); i += 2; continue; }
        const modEnter = seq.match(/^\x1b\[(?:13;[2-9]u|27;[2-9];13~)/);
        if (modEnter) { out.push({ kind: 'newline' }); i += modEnter[0].length; continue; }
        if (seq.startsWith('\x1b[A') || seq.startsWith('\x1bOA')) { out.push({ kind: 'up' }); i += 3; continue; }
        if (seq.startsWith('\x1b[B') || seq.startsWith('\x1bOB')) { out.push({ kind: 'down' }); i += 3; continue; }
        if (seq.startsWith('\x1b[C') || seq.startsWith('\x1bOC')) { out.push({ kind: 'right' }); i += 3; continue; }
        if (seq.startsWith('\x1b[D') || seq.startsWith('\x1bOD')) { out.push({ kind: 'left' }); i += 3; continue; }
        if (seq.startsWith('\x1b[H') || seq.startsWith('\x1bOH') || seq.startsWith('\x1b[1~') || seq.startsWith('\x1b[7~')) {
          out.push({ kind: 'home' });
          i += seq.startsWith('\x1b[1~') || seq.startsWith('\x1b[7~') ? 4 : 3;
          continue;
        }
        if (seq.startsWith('\x1b[F') || seq.startsWith('\x1bOF') || seq.startsWith('\x1b[4~') || seq.startsWith('\x1b[8~')) {
          out.push({ kind: 'end' });
          i += seq.startsWith('\x1b[4~') || seq.startsWith('\x1b[8~') ? 4 : 3;
          continue;
        }
        if (seq.startsWith('\x1b[5~')) { out.push({ kind: 'pageUp' }); i += 4; continue; }
        if (seq.startsWith('\x1b[6~')) { out.push({ kind: 'pageDown' }); i += 4; continue; }
        if (seq.startsWith('\x1b[3~')) { out.push({ kind: 'delete' }); i += 4; continue; }
        if (seq.startsWith('\x1b[Z')) { out.push({ kind: 'shiftTab' }); i += 3; continue; }
        if (seq.length >= 2 && (seq[1] === 'v' || seq[1] === 'V')) { out.push({ kind: 'alt', key: 'v' }); i += 2; continue; }
        const csi = seq.match(/^\x1b\[[0-9;?]*[A-Za-z~u]/);
        if (csi) { i += csi[0].length; continue; }
        out.push({ kind: 'escape' });
        i += 1;
        continue;
      }

      if (ch === '\r' || ch === '\n') { out.push({ kind: 'enter' }); i++; continue; }
      if (ch === '\t') { out.push({ kind: 'tab' }); i++; continue; }
      if (code === 0x7f || code === 0x08) { out.push({ kind: 'backspace' }); i++; continue; }
      if (code >= 1 && code <= 26) {
        out.push({ kind: 'ctrl', key: String.fromCharCode(code + 96) });
        i++;
        continue;
      }
      if (code < 0x20) { i++; continue; }

      let j = i;
      while (j < input.length) {
        const c = input.charCodeAt(j);
        if (c < 0x20 || c === 0x7f) break;
        j++;
      }
      out.push({ kind: 'text', text: input.slice(i, j) });
      i = j;
    }
    return out;
  }
}

// Newline markers are presentation only: a literal ↵ in a code sample is not a line break.
function visual(text: string): string {
  return text.replace(/\n/g, '↵');
}

export class LineEditor {
  private clusters: string[] = [];
  private cursor = 0;
  private pastes = new Map<string, string>();
  private pasteSeq = 0;
  private history: string[] = [];
  private historyIdx = -1;
  private draft = '';
  private draftPastes?: Map<string, string>;

  /** Raw visual text in the input bar (large pastes folded as `[paste #N +M lines]`, newlines shown as `↵`). */
  get value(): string {
    return visual(this.clusters.join(''));
  }

  /** Expanded text to send on Enter, including folded pastes. */
  submitValue(): string {
    let text = this.clusters.join('');
    for (const [token, content] of this.pastes.entries()) {
      text = text.split(token).join(content);
    }
    return text;
  }

  get isEmpty(): boolean {
    return this.clusters.length === 0;
  }

  get beforeCursor(): string {
    return visual(this.clusters.slice(0, this.cursor).join(''));
  }

  /** Walk backwards by display cells, never slicing a grapheme or rescanning the hidden prefix. */
  visibleBeforeCursor(columns: number): string {
    if (columns <= 0) return '';
    let start = this.cursor;
    let used = 0;
    while (start > 0) {
      const width = graphemeWidth(visual(this.clusters[start - 1]!));
      if (used + width > columns) break;
      used += width;
      start--;
    }
    if (!start) return this.beforeCursor;
    while (used >= columns) used -= graphemeWidth(visual(this.clusters[start++]!));
    return '…' + visual(this.clusters.slice(start, this.cursor).join(''));
  }

  get afterCursor(): string {
    return visual(this.clusters.slice(this.cursor).join(''));
  }

  set(text: string): void {
    this.clusters = splitGraphemes(text.replace(/\r\n?/g, '\n'));
    this.cursor = this.clusters.length;
  }

  /** Replace the current `@query` token before the cursor with a completed `@path `. */
  completeAtToken(replacement: string): void {
    const before = this.beforeCursor;
    const atMatch = before.match(/(?:^|\s)(@[^\s]*)$/);
    if (!atMatch) {
      this.insertText(replacement);
      return;
    }
    const tokenLen = splitGraphemes(atMatch[1]!).length;
    const repClusters = splitGraphemes(replacement);
    this.clusters.splice(this.cursor - tokenLen, tokenLen, ...repClusters);
    this.cursor = this.cursor - tokenLen + repClusters.length;
  }

  insertText(raw: string, pasted = false): void {
    const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const lineCount = normalized.split('\n').length;
    if (pasted && (lineCount > 3 || normalized.length > 240)) {
      const id = ++this.pasteSeq;
      const token = lineCount > 1 ? `[paste #${id} +${lineCount} lines]` : `[paste #${id} ${normalized.length} chars]`;
      this.pastes.set(token, normalized);
      const parts = splitGraphemes(token);
      this.clusters.splice(this.cursor, 0, ...parts);
      this.cursor += parts.length;
      return;
    }
    const parts = splitGraphemes(normalized);
    this.clusters.splice(this.cursor, 0, ...parts);
    this.cursor += parts.length;
  }

  recordHistory(entry: string): void {
    const trimmed = entry.trim();
    if (!trimmed) return;
    if (this.history.at(-1) !== trimmed) {
      this.history.push(trimmed);
      if (this.history.length > 60) this.history.shift();
    }
    this.historyIdx = -1;
    this.draft = '';
  }

  historyPrev(): boolean {
    if (!this.history.length) return false;
    if (this.historyIdx < 0) {
      this.draft = this.clusters.join('');
      this.draftPastes = this.pastes;
      this.historyIdx = this.history.length - 1;
    } else if (this.historyIdx > 0) {
      this.historyIdx--;
    } else {
      return false;
    }
    this.recallHistory();
    return true;
  }

  private recallHistory(): void {
    const text = this.history[this.historyIdx]!;
    this.pastes = new Map();
    this.set('');
    this.insertText(text, true);
  }

  historyNext(): boolean {
    if (this.historyIdx < 0) return false;
    if (this.historyIdx < this.history.length - 1) {
      this.historyIdx++;
      this.recallHistory();
    } else {
      this.historyIdx = -1;
      this.pastes = this.draftPastes!;
      this.draftPastes = undefined;
      this.set(this.draft);
    }
    return true;
  }

  clear(): void {
    this.clusters = [];
    this.cursor = 0;
    this.pastes.clear();
    this.draftPastes = undefined;
    this.historyIdx = -1;
    this.draft = '';
  }

  handle(ev: KeyEvent): boolean {
    switch (ev.kind) {
      case 'text':
        this.insertText(ev.text, ev.pasted);
        return true;
      case 'newline':
        this.insertText('\n');
        return true;
      case 'backspace':
        if (this.cursor > 0) {
          this.clusters.splice(this.cursor - 1, 1);
          this.cursor--;
        }
        return true;
      case 'delete':
        if (this.cursor < this.clusters.length) {
          this.clusters.splice(this.cursor, 1);
        }
        return true;
      case 'left':
        this.cursor = Math.max(0, this.cursor - 1);
        return true;
      case 'right':
        this.cursor = Math.min(this.clusters.length, this.cursor + 1);
        return true;
      case 'home':
        this.cursor = 0;
        return true;
      case 'end':
        this.cursor = this.clusters.length;
        return true;
      case 'ctrl':
        if (ev.key === 'a') { this.cursor = 0; return true; }
        if (ev.key === 'e') { this.cursor = this.clusters.length; return true; }
        if (ev.key === 'u') { this.clusters.splice(0, this.cursor); this.cursor = 0; return true; }
        if (ev.key === 'k') { this.clusters.splice(this.cursor); return true; }
        if (ev.key === 'w') {
          const end = this.cursor;
          while (this.cursor > 0 && this.clusters[this.cursor - 1] === ' ') this.cursor--;
          while (this.cursor > 0 && this.clusters[this.cursor - 1] !== ' ') this.cursor--;
          this.clusters.splice(this.cursor, end - this.cursor);
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  renderWithCursor(cursorWrap: (ch: string) => string, columns = Infinity): string {
    const under = visual(this.clusters[this.cursor] ?? ' ');
    const available = columns - graphemeWidth(under);
    const before = this.visibleBeforeCursor(available);
    const after = visual(this.clusters.slice(this.cursor + 1).join(''));
    return before + cursorWrap(under) + truncateAnsi(after, available - visWidth(before));
  }
}
