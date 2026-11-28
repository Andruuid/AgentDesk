// Builds the webviews (S-05) into dist/webview/ with stable file names
// (chat.js/.css, board.js/.css from S-10, item.js/.css from S-12) so the
// panels can reference them via asWebviewUri. Output: ES module scripts
// only; no eval, no inline code, no WebAssembly.
//
// One build environment per webview, built one after the other, so every
// bundle is self-contained: a shared chunk would be one more module import
// to get past the CSP. A new webview adds an entry to WEBVIEWS.

import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type EnvironmentOptions } from 'vite';

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

const WEBVIEWS = {
  chat: 'src/chat/main.tsx',
  board: 'src/board/main.tsx',
  item: 'src/item/main.tsx',
  settings: 'src/settings/main.tsx',
  sidebar: 'src/sidebar/main.tsx',
} as const;

export default defineConfig(({ mode }) => {
  const environment = (name: string, entry: string, first: boolean): EnvironmentOptions => ({
    consumer: 'client',
    build: {
      outDir: here('../dist/webview'),
      emptyOutDir: first,
      target: 'es2022',
      sourcemap: mode !== 'production',
      minify: mode === 'production',
      modulePreload: false,
      cssCodeSplit: true,
      // One self-contained file per webview on purpose (no code splitting,
      // see above), loaded from disk, so Vite's 500 kB network hint doesn't
      // apply. chat/item carry React + markdown-it + highlight.js (~0.6 MB).
      chunkSizeWarningLimit: 1024,
      rolldownOptions: {
        input: { [name]: here(entry) },
        output: {
          format: 'es',
          codeSplitting: false,
          entryFileNames: '[name].js',
          chunkFileNames: '[name].js',
          assetFileNames: '[name][extname]',
        },
      },
    },
  });
  const names = Object.keys(WEBVIEWS) as (keyof typeof WEBVIEWS)[];
  return {
    root: here('.'),
    // Relative asset URLs: the sidebar's codicon.ttf is referenced from
    // sidebar.css as ./codicon.ttf (resolved against the webview URI).
    base: './',
    plugins: [react()],
    publicDir: false,
    environments: Object.fromEntries(names.map((n, i) => [n, environment(n, WEBVIEWS[n], i === 0)])),
    builder: {
      async buildApp(builder) {
        for (const n of names) await builder.build(builder.environments[n]!);
      },
    },
  };
});
