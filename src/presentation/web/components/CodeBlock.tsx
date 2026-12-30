import React, { memo, useEffect, useMemo, useRef, useState } from 'react';
import Prism from 'prismjs';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-diff';
import { getActiveWordConfig } from '../lib/format';

const LANG_ALIASES: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  py: 'python',
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  yml: 'json',
  html: 'markup',
  xml: 'markup',
  svg: 'markup',
  patch: 'diff',
};

export const SyntaxText = memo(function SyntaxText({ text, language = 'typescript' }: { text: string; language?: string }) {
  const html = useMemo(() => {
    const grammar = Prism.languages[LANG_ALIASES[language] ?? language];
    return grammar && text.length < 150000 ? Prism.highlight(text, grammar, language) : null;
  }, [text, language]);
  return html ? <span dangerouslySetInnerHTML={{ __html: html }} /> : <>{text}</>;
});

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

function buildLineNumbersText(count: number): string {
  const nums = new Array<string>(count);
  for (let i = 0; i < count; i++) nums[i] = String(i + 1);
  return nums.join('\n');
}

export interface CodeBlockProps {
  text: string;
  language?: string;
  numbered?: boolean;
  /** When true, skip Prism syntax highlighting during high-frequency token streaming to prevent layout/CPU jitter. */
  streaming?: boolean;
}

export const CodeBlock = memo(function CodeBlock({
  text,
  language = '',
  numbered = false,
  streaming = false,
}: CodeBlockProps) {
  const isEn = getActiveWordConfig().language === 'en';
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [expanded, setExpanded] = useState(false);
  const [line, setLine] = useState('1');
  const preRef = useRef<HTMLPreElement>(null);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const rawLang = language.trim().toLowerCase();
  const lang = LANG_ALIASES[rawLang] ?? rawLang;
  const lineCount = useMemo(() => countLines(text), [text]);
  const lineNumbersText = useMemo(
    () => (numbered ? buildLineNumbersText(lineCount) : ''),
    [numbered, lineCount],
  );

  const highlightedHtml = useMemo(() => {
    if (streaming) return null;
    const grammar = Prism.languages[lang];
    return grammar && text.length < 150000 ? Prism.highlight(text, grammar, lang) : null;
  }, [text, lang, streaming]);

  const jump = () => {
    const target = Math.max(1, Math.min(lineCount, Number.parseInt(line, 10) || 1));
    setLine(String(target));
    const pre = preRef.current;
    if (pre) {
      const height = Number.parseFloat(getComputedStyle(pre).lineHeight) || 20;
      pre.scrollTo({ top: Math.max(0, (target - 3) * height), behavior: 'auto' });
    }
  };

  const copyLabel =
    copyState === 'copied'
      ? (isEn ? 'Copied' : '已复制')
      : copyState === 'failed'
        ? (isEn ? 'Copy failed' : '复制失败')
        : (isEn ? 'Copy' : '复制');

  return (
    <div
      className={`code-block${numbered ? ' numbered' : ''}${expanded ? ' expanded' : ''}${streaming ? ' is-streaming' : ''}`}
    >
      <div className="code-toolbar">
        <span>
          {language || 'text'} · {lineCount} {isEn ? (lineCount === 1 ? 'line' : 'lines') : '行'}
        </span>
        <div className="code-toolbar-actions" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          {numbered && lineCount > 30 && (
            <>
              <input
                type="number"
                min={1}
                max={lineCount}
                aria-label={isEn ? 'Jump to line' : '跳转到代码行'}
                value={line}
                onChange={(e) => setLine(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') jump();
                }}
              />
              <button type="button" onClick={jump}>
                {isEn ? 'Go' : '跳行'}
              </button>
              <button type="button" aria-pressed={expanded} onClick={() => setExpanded((v) => !v)}>
                {expanded ? (isEn ? 'Collapse' : '收起') : (isEn ? 'Expand' : '展开阅读')}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={async () => {
              if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
              try {
                await navigator.clipboard.writeText(text);
                setCopyState('copied');
              } catch {
                setCopyState('failed');
              }
              copyTimer.current = window.setTimeout(() => {
                copyTimer.current = null;
                setCopyState('idle');
              }, 1800);
            }}
          >
            {copyLabel}
          </button>
        </div>
      </div>
      <pre
        ref={preRef}
        tabIndex={0}
        style={
          numbered
            ? {
                maxHeight: expanded ? '75vh' : 420,
                overflow: 'auto',
                lineHeight: '20px',
                fontSize: 'var(--code-font-size, 12px)',
              }
            : { fontSize: 'var(--code-font-size, 12px)' }
        }
      >
        {highlightedHtml ? (
          <code dangerouslySetInnerHTML={{ __html: highlightedHtml }} />
        ) : (
          <code>{text}</code>
        )}
        {numbered && (
          <span
            className="code-numbers"
            aria-hidden="true"
            style={{ whiteSpace: 'pre', lineHeight: 'inherit' }}
          >
            {lineNumbersText}
          </span>
        )}
      </pre>
    </div>
  );
});
