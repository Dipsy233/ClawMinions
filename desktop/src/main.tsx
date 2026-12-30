import React from 'react';
import ReactDOM from 'react-dom/client';
import '@claw-web/tokens.css';
import './styles/app.css';
import './features/chat/recipients.css';
import './styles/dock.css';
import './styles/motion.css';
import './styles/workbench.css';
import './features/extensions/extensions.css';
import './features/settings/settings-scope.css';
import '@claw-web/finishing.css';
import './features/chat/crew.css';
import { App } from './App';
import { AppErrorBoundary } from '@claw-web/components/ErrorBoundary';
import { applyTypographyPreferences, getUserPreferences } from '@claw-web/lib/preferences';
import { applyCustomAccent, applyTheme, readStoredCustomAccent, readStoredTheme, watchDisplayPreferences } from '@claw-web/lib/theme';

// Apply saved theme, accent and typography scale before first paint.
applyTheme(readStoredTheme());
applyCustomAccent(readStoredCustomAccent());
applyTypographyPreferences(getUserPreferences());
watchDisplayPreferences(() => getUserPreferences().appearance);

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
