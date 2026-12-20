import { AppErrorBoundary } from '@claw-web/components/ErrorBoundary';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { App as NativeApp } from '@capacitor/app';
import App from './App';
import '@claw-web/tokens.css';
import './styles/mobile.css';
import '@claw-web/finishing.css';

function updateViewport() {
  document.documentElement.style.setProperty('--app-height', `${window.visualViewport?.height ?? window.innerHeight}px`);
}
updateViewport();
let viewportTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleViewport = () => {
  if (viewportTimer) clearTimeout(viewportTimer);
  viewportTimer = setTimeout(() => {
    viewportTimer = undefined;
    requestAnimationFrame(updateViewport);
  }, 80);
};
window.visualViewport?.addEventListener('resize', scheduleViewport);
window.addEventListener('resize', scheduleViewport);
if (Capacitor.isNativePlatform()) {
  void NativeApp.addListener('backButton', () => {
    const handled = !window.dispatchEvent(new CustomEvent('android-back', { cancelable: true }));
    if (!handled) void NativeApp.minimizeApp();
  });
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><AppErrorBoundary><App /></AppErrorBoundary></React.StrictMode>);
