import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const root = fileURLToPath(new URL('.', import.meta.url));
const sharedView = fileURLToPath(new URL('../src/shared/view/index.ts', import.meta.url));
const sharedViewDir = fileURLToPath(new URL('../src/shared/view', import.meta.url));
const tuiDir = fileURLToPath(new URL('../src/tui', import.meta.url));
const sharedWebDir = fileURLToPath(new URL('../src/shared/web', import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@claw-view': sharedView,
      '@claw-tui': tuiDir,
      '@claw-web': sharedWebDir,
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: { allow: [root, sharedViewDir, tuiDir, sharedWebDir] },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('react-dom') || /[\\/]react[\\/]/.test(id) || id.includes('scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('@capacitor')) {
            return 'vendor-capacitor';
          }
          return 'vendor';
        },
      },
    },
  },
});
