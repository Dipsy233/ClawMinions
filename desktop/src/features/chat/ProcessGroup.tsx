import React from 'react';
import { Icon } from '@claw-web/components/Icons';

export function ProcessGroup({ tools, thoughts, members = [], open, onToggle, children }: {
  tools: number; thoughts: number; members?: string[]; open: boolean; onToggle: () => void; children: () => React.ReactNode;
}) {
  const participants = [...new Set(members)].join('、');
  return <div className="process-group">
    <button className="process-summary" aria-expanded={open} onClick={onToggle}>
      <span className="process-count"><Icon name="right" className="trace-chev" />{tools + thoughts} 项执行记录</span>
      <small title={participants}>{participants && `${participants} · `}{tools} 次工具调用 · {thoughts} 段思考</small>
    </button>
    {open && <div className="process-details">{children()}</div>}
  </div>;
}
