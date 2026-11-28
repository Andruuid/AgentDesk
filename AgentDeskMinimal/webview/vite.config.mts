// Builds the board webview into one self-contained ES module and CSS file.
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  root: here,
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('../dist/webview', import.meta.url)),
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: false,
    cssCodeSplit: false,
    rollupOptions: {
      input: { board: fileURLToPath(new URL('./src/main.tsx', import.meta.url)) },
      output: {
        entryFileNames: '[name].js',
        assetFileNames: (a) => (a.names?.some((n) => n.endsWith('.css')) ? 'board.css' : '[name][extname]'),
      },
    },
  },
});
