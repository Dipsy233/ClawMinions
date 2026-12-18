import React from 'react';
import ReactDOM from 'react-dom/client';
import './styles/app.css';
import './styles/dock.css';
import './styles/motion.css';
import './styles/workbench.css';
import './styles/extensions.css';
import { App } from './App';
import { applyCustomAccent, applyTheme, readStoredCustomAccent, readStoredTheme, watchDisplayPreferences } from './lib/theme';

// Apply the saved accent before the first paint so the window never flashes the default color.
applyTheme(readStoredTheme());
applyCustomAccent(readStoredCustomAccent());
watchDisplayPreferences();
ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
