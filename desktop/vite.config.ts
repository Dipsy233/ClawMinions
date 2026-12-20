import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(rootDir, '..');

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    dedupe: ['react', 'react-dom'],
    alias: {
      '@claw-view': resolve(repoRoot, 'src/shared/view/index.ts'),
      '@claw-tui': resolve(repoRoot, 'src/tui'),
      '@claw-web': resolve(repoRoot, 'src/shared/web'),
    },
  },
  server: {
    port: 1420,
    strictPort: true,
    fs: {
      allow: [rootDir, resolve(repoRoot, 'src/tui'), resolve(repoRoot, 'src/shared')],
    },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    target: 'es2022',
    minify: !process.env.TAURI_ENV_DEBUG ? 'esbuild' : false,
    sourcemap: Boolean(process.env.TAURI_ENV_DEBUG),
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('react-dom') || /[\\/]react[\\/]/.test(id) || id.includes('scheduler')) {
            return 'vendor-react';
          }
          if (id.includes('prismjs')) {
            return 'vendor-prism';
          }
          if (id.includes('@tauri-apps')) {
            return 'vendor-tauri';
          }
          return 'vendor';
        },
      },
    },
  },
});
