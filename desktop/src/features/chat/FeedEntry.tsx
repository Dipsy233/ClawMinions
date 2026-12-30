import { ScopedErrorBoundary } from '@claw-web/components/ErrorBoundary';
import React, { createContext, useContext } from 'react';

const ExpansionContext = createContext<{ open: boolean; toggle: () => void } | undefined>(undefined);
export const useEntryExpansion = () => useContext(ExpansionContext);

export function FeedEntry({ entryKey, children, expanded, onToggle }: {
  entryKey: string; children: React.ReactNode; expanded?: boolean; onToggle?: () => void;
}) {
  return <div data-entry={entryKey} className="feed-entry">
    <ExpansionContext.Provider value={onToggle ? { open: Boolean(expanded), toggle: onToggle } : undefined}>
      <ScopedErrorBoundary scope="消息">{children}</ScopedErrorBoundary>
    </ExpansionContext.Provider>
  </div>;
}
