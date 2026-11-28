// Builds the webviews (S-05) into dist/webview/ with stable file names
// (chat.js, chat.css) so the panels can reference them via asWebviewUri.
// Output: ES module scripts only; no eval, no inline code, no WebAssembly.
// Later webviews (board S-10, item S-12) add an entry to `input`.

import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig(({ mode }) => ({
  root: here('.'),
  plugins: [react()],
  publicDir: false,
  build: {
    outDir: here('../dist/webview'),
    emptyOutDir: true,
    target: 'es2022',
    sourcemap: mode !== 'production',
    minify: mode === 'production',
    modulePreload: false,
    cssCodeSplit: true,
    rolldownOptions: {
      input: { chat: here('src/chat/main.tsx') },
      output: {
        format: 'es',
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
        assetFileNames: '[name][extname]',
      },
    },
  },
}));
