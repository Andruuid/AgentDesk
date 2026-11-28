import { defineConfig } from 'vitest/config';

// Two projects: unit tests for src/** (node; core/ has no vscode import) and
// webview tests for webview-ui/** (happy-dom, S-05).
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'extension', include: ['src/**/*.test.ts'], environment: 'node' } },
      { test: { name: 'webview', include: ['webview-ui/**/*.test.{ts,tsx}'], environment: 'happy-dom' } },
    ],
  },
});
