import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { RunView } from '../../presentation/view/index.js';
import type { UiSkin } from '../skin/types.js';
import type { Styler } from '../term/ansi.js';
import { joinColumns, padRight, truncateAnsi } from '../term/width.js';
import { actorName, allTouchedFiles, t } from './format.js';

export interface DiffLabels {
  loading: string;
  content: (path: string) => string;
  missing: string;
  file: (path: string) => string;
}

export const diffLabels = (skin: UiSkin): DiffLabels => ({
  loading: t(skin, 'diff.loading'),
  content: p => t(skin, 'diff.content', { p }),
  missing: t(skin, 'diff.missing'),
  file: p => t(skin, 'diff.fileLabel', { p }),
});

export class DiffCache {
  private readonly entries = new Map<string, { at: number; lines: string[] }>();
  private readonly inflight = new Set<string>();

  getLines(workspace: string, relPath: string, onLoaded: () => void, labels: DiffLabels): string[] {
    const key = `${workspace}::${relPath}`;
    const cached = this.entries.get(key);
    const now = Date.now();
    if (cached && now - cached.at < 3000) return cached.lines;

    if (!this.inflight.has(key)) {
      this.inflight.add(key);
      void this.loadDiff(workspace, relPath, labels)
        .then(lines => {
          this.entries.set(key, { at: Date.now(), lines });
          onLoaded();
        })
        .finally(() => {
          this.inflight.delete(key);
        });
    }
    return cached?.lines ?? [labels.loading];
  }

  private loadDiff(workspace: string, relPath: string, labels: DiffLabels): Promise<string[]> {
    return new Promise(done => {
      execFile(
        'git',
        ['-C', workspace, 'diff', '--no-color', '--unified=3', '--', relPath],
        { timeout: 2500, windowsHide: true, maxBuffer: 512 * 1024 },
        async (err, stdout) => {
          if (!err && stdout.trim()) {
            done(stdout.replace(/\r\n/g, '\n').split('\n').slice(0, 300));
            return;
          }
          try {
            const raw = await readFile(resolve(workspace, relPath), 'utf8');
            const preview = raw.replace(/\r\n/g, '\n').split('\n').slice(0, 120);
            done([labels.content(relPath), ...preview.map((l, i) => `+${String(i + 1).padStart(4)}  ${l}`)]);
          } catch {
            done([labels.file(relPath), '', labels.missing]);
          }
        },
      );
    });
  }
}

function colorDiffLine(line: string, st: Styler): string {
  if (line.startsWith('+++') || line.startsWith('---')) return st.bold(line, 'muted');
  if (line.startsWith('@@')) return st.fg('waiting', line);
  if (line.startsWith('+')) return st.fg('done', line);
  if (line.startsWith('-')) return st.fg('error', line);
  return st.muted(line);
}

export function renderDiffPanel(
  v: RunView,
  workspace: string,
  cache: DiffCache,
  fileIdx: number,
  diffScroll: number,
  onAsyncLoad: () => void,
  skin: UiSkin,
  st: Styler,
  width: number,
  height: number,
): { lines: string[]; maxDiffScroll: number } {
  const touched = allTouchedFiles(v);
  if (touched.length === 0) {
    return {
      lines: [
        ` ${st.bold(t(skin, 'tab.diff'))}`,
        st.fg('border', '─'.repeat(width)),
        '',
        ` ${st.dim(t(skin, 'diff.empty'))}`,
      ],
      maxDiffScroll: 0,
    };
  }

  const sel = Math.max(0, Math.min(fileIdx, touched.length - 1));
  const current = touched[sel]!;
  const leftW = Math.min(38, Math.max(26, Math.floor(width * 0.32)));
  const rightW = Math.max(20, width - leftW - 1);

  const leftLines: string[] = [
    truncateAnsi(` ${st.bold(t(skin, 'diff.files', { n: touched.length }))}`, leftW),
    st.fg('border', '─'.repeat(leftW)),
  ];

  const listCap = Math.max(1, height - 3);
  const start = Math.max(0, Math.min(sel - Math.floor(listCap / 2), touched.length - listCap));
  for (let i = 0; i < listCap; i++) {
    const item = touched[start + i];
    if (!item) { leftLines.push(''); continue; }
    const on = start + i === sel;
    const owners = item.owners.map(id => actorName(v, id, skin)).join(',');
    const row = padRight(` ${skin.glyphs.seals.writable} ${item.path} ${st.dim(`← ${owners}`)}`, leftW);
    leftLines.push(on ? st.selected(row) : row);
  }
  if (v.snapshots.length) {
    leftLines.push(truncateAnsi(` ${st.fg('done', t(skin, 'diff.snapshots', { n: v.snapshots.length }))}`, leftW));
  }

  const rawDiff = cache.getLines(workspace, current.path, onAsyncLoad, diffLabels(skin));
  const bodyCap = Math.max(1, height - 2);
  const maxDiffScroll = Math.max(0, rawDiff.length - bodyCap);
  const clamped = Math.max(0, Math.min(diffScroll, maxDiffScroll));
  const ownersFull = current.owners.map(id => actorName(v, id, skin)).join('、');

  const rightLines: string[] = [
    truncateAnsi(` ${st.bold(current.path, 'brand')} ${st.dim(`· ${ownersFull}`)}`, rightW),
    st.fg('border', '─'.repeat(rightW)),
    ...rawDiff.slice(clamped, clamped + bodyCap).map(l => truncateAnsi(' ' + colorDiffLine(l, st), rightW)),
  ];

  return {
    lines: joinColumns(leftLines, leftW, st.fg('border', '│'), rightLines, rightW, height),
    maxDiffScroll,
  };
}
