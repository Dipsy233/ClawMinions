import React from 'react';
import ReactDOM from 'react-dom/client';
import '@claw-web/tokens.css';
import './styles/app.css';
import './styles/recipients.css';
import './styles/dock.css';
import './styles/motion.css';
import './styles/workbench.css';
import './styles/extensions.css';
import './styles/settings-scope.css';
import '@claw-web/finishing.css';
import './styles/crew.css';
import { App } from './App';
import { AppErrorBoundary } from './components/ErrorBoundary';
import { applyTypographyPreferences, getUserPreferences } from './lib/preferences';
import { applyCustomAccent, applyTheme, readStoredCustomAccent, readStoredTheme, watchDisplayPreferences } from './lib/theme';

// Apply saved theme, accent, typography scale, and nautical skin before first paint.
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
