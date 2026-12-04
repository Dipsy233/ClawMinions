import { splitGraphemes } from './width.js';

export type KeyEvent =
  | { kind: 'up' | 'down' | 'left' | 'right' | 'pageUp' | 'pageDown' | 'home' | 'end' | 'tab' | 'shiftTab' | 'enter' | 'backspace' | 'delete' | 'escape' }
  | { kind: 'ctrl'; key: string }
  | { kind: 'text'; text: string; pasted?: boolean };

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';

export class KeyParser {
  private pasting = false;
  private pasteBuf = '';

  feed(chunk: string): KeyEvent[] {
    const events: KeyEvent[] = [];
    let rest = chunk;

    while (rest.length > 0) {
      if (this.pasting) {
        const endIdx = rest.indexOf(PASTE_END);
        if (endIdx < 0) {
          this.pasteBuf += rest;
          break;
        }
        this.pasteBuf += rest.slice(0, endIdx);
        this.pasting = false;
        const clean = this.pasteBuf.replace(/[\r\n]+/g, ' ').trim();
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

      events.push(...this.parseNormal(rest));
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
        const csi = seq.match(/^\x1b\[[0-9;?]*[A-Za-z~]/);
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

export class LineEditor {
  private clusters: string[] = [];
  private cursor = 0;

  get value(): string {
    return this.clusters.join('');
  }

  get isEmpty(): boolean {
    return this.clusters.length === 0;
  }

  get beforeCursor(): string {
    return this.clusters.slice(0, this.cursor).join('');
  }

  get afterCursor(): string {
    return this.clusters.slice(this.cursor).join('');
  }

  set(text: string): void {
    this.clusters = splitGraphemes(text);
    this.cursor = this.clusters.length;
  }

  clear(): void {
    this.clusters = [];
    this.cursor = 0;
  }

  handle(ev: KeyEvent): boolean {
    switch (ev.kind) {
      case 'text': {
        const parts = splitGraphemes(ev.text);
        this.clusters.splice(this.cursor, 0, ...parts);
        this.cursor += parts.length;
        return true;
      }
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
          while (this.cursor > 0 && this.clusters[this.cursor - 1] === ' ') {
            this.clusters.splice(--this.cursor, 1);
          }
          while (this.cursor > 0 && this.clusters[this.cursor - 1] !== ' ') {
            this.clusters.splice(--this.cursor, 1);
          }
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  renderWithCursor(cursorWrap: (ch: string) => string): string {
    const before = this.clusters.slice(0, this.cursor).join('');
    const under = this.clusters[this.cursor] ?? ' ';
    const after = this.clusters.slice(this.cursor + 1).join('');
    return `${before}${cursorWrap(under)}${after}`;
  }
}
