import React, { memo } from 'react';

interface FrozenProps {
  start: number; end: number; revision: unknown; decoration: string;
  render: (start: number, end: number) => React.ReactNode;
}
/** Historical render closures are intentionally ignored only while all history/decorations are unchanged. */
export const FrozenFeedChunk = memo(function FrozenFeedChunk({ start, end, render }: FrozenProps) {
  return <>{render(start, end)}</>;
}, (previous, next) => previous.start === next.start && previous.end === next.end
  && previous.revision === next.revision && previous.decoration === next.decoration);

export function LiveTailChunk({ children }: { children: React.ReactNode }) { return <>{children}</>; }
