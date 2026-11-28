// @vscode/test-cli config for the smoke tests (S-03). Run with
// `npm run test:smoke` (builds dist/ and out/test/smoke first). CI runs it on
// every OS (xvfb on Linux); it is not part of `npm run check`.
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'out/test/smoke/**/*.test.js',
  version: 'stable',
  // A throwaway empty workspace; the default vault path is only read, never created.
  launchArgs: ['--disable-extensions', '--disable-workspace-trust'],
  mocha: { ui: 'bdd', timeout: 60_000 },
});
