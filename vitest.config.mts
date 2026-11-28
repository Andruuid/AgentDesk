import { defineConfig } from 'vitest/config';

// Unit tests for src/** (core/ has no vscode import). Webview tests
// (happy-dom) are added as a separate project in S-05.
export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
  },
});
