import React from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor } from '@capacitor/core';
import { App as NativeApp } from '@capacitor/app';
import App from './App';
import './styles/mobile.css';

function updateViewport() {
  document.documentElement.style.setProperty('--app-height', `${window.visualViewport?.height ?? window.innerHeight}px`);
}
updateViewport();
window.visualViewport?.addEventListener('resize', updateViewport);
window.addEventListener('resize', updateViewport);
if (Capacitor.isNativePlatform()) {
  void NativeApp.addListener('backButton', () => {
    const handled = !window.dispatchEvent(new CustomEvent('android-back', { cancelable: true }));
    if (!handled) void NativeApp.minimizeApp();
  });
}
createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
