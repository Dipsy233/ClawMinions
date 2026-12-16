import React, { memo, useMemo, useRef, useState } from 'react';
import Prism from 'prismjs';
import 'prismjs/components/prism-typescript';
import 'prismjs/components/prism-jsx';
import 'prismjs/components/prism-tsx';
import 'prismjs/components/prism-json';
import 'prismjs/components/prism-bash';
import 'prismjs/components/prism-python';
import 'prismjs/components/prism-diff';

export const CodeBlock = memo(function CodeBlock({ text, language = '', numbered = false }: { text: string; language?: string; numbered?: boolean }) {
  const [status, setStatus] = useState('复制');
  const [expanded, setExpanded] = useState(false);
  const [line, setLine] = useState('1');
  const preRef = useRef<HTMLPreElement>(null);
  const lang = ({ js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', html: 'markup', svg: 'markup' } as Record<string, string>)[language] ?? language;
  const lineCount = useMemo(() => text.split('\n').length, [text]);
  const code = useMemo(() => {
    const grammar = Prism.languages[lang];
    return grammar && text.length < 150000 ? Prism.highlight(text, grammar, lang) : null;
  }, [text, lang]);
  const jump = () => {
    const target = Math.max(1, Math.min(lineCount, Number.parseInt(line, 10) || 1));
    setLine(String(target));
    const pre = preRef.current;
    if (pre) {
      const height = Number.parseFloat(getComputedStyle(pre).lineHeight) || 20;
      pre.scrollTo({ top: Math.max(0, (target - 3) * height), behavior: 'auto' });
    }
  };
  return <div className={`code-block ${numbered ? 'numbered' : ''} ${expanded ? 'expanded' : ''}`}>
    <div className="code-toolbar"><span>{language || 'text'} · {lineCount} 行</span>
      {numbered && lineCount > 30 && <><input type="number" min={1} max={lineCount} aria-label="跳转到代码行" value={line} onChange={e => setLine(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') jump(); }} /><button onClick={jump}>跳行</button><button aria-pressed={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? '收起' : '展开阅读'}</button></>}
      <button onClick={async () => {
        try { await navigator.clipboard.writeText(text); setStatus('已复制'); } catch { setStatus('复制失败'); }
      }}>{status}</button></div>
    <pre ref={preRef} tabIndex={0} style={numbered ? { maxHeight: expanded ? '75vh' : 420, overflow: 'auto', lineHeight: '20px' } : undefined}>{code ? <code dangerouslySetInnerHTML={{ __html: code }} /> : <code>{text}</code>}
      {numbered && <span className="code-numbers" aria-hidden="true">{Array.from({ length: lineCount }, (_, i) => <span key={i}>{i + 1}</span>)}</span>}
    </pre>
  </div>;
});
