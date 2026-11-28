// @vscode/test-cli config for the smoke tests (S-03). Run with
// `npm run test:smoke` (builds dist/ and out/test/smoke first). CI runs it on
// every OS (xvfb on Linux); it is not part of `npm run check`.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'out/test/smoke/**/*.test.js',
  version: 'stable',
  // A throwaway workspace folder (S-09 asserts no .vscode/settings.json appears in it).
  workspaceFolder: mkdtempSync(join(tmpdir(), 'agentdesk-smoke-ws-')),
  // The default vault path is only read, never created (the S-09 test uses its own temp vault).
  launchArgs: ['--disable-extensions', '--disable-workspace-trust'],
  mocha: { ui: 'bdd', timeout: 60_000 },
});
