// Bundles the extension host code into one CommonJS file.
// S-31 adds the search index worker (`dist/indexWorker.js`, run in a
// worker_threads Worker). `node:sqlite` is Node's built-in SQLite (the
// extension host of VS Code >= 1.146 runs Node 24), so it stays external.
// The webview package is built by Vite from webview-ui/ (S-05).
// S-33: pdfjs-dist (legacy build, ESM) is bundled into dist/indexWorker.js
// as CJS and loaded lazily on the first PDF (see src/core/index/pdfText.ts);
// checked under VS Code's runtime (ELECTRON_RUN_AS_NODE). Its optional
// @napi-rs/canvas is only probed via createRequire at runtime: not bundled,
// not shipped.
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: { extension: 'src/extension.ts', indexWorker: 'src/core/index/indexWorker.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  // S-35: the Copilot SDK finds its per-platform runtime package
  // (@microsoft/copilot-sdk-<platform>) next to itself in node_modules, so it
  // is loaded from there at runtime, not bundled (.vscodeignore ships it).
  external: ['vscode', 'node:sqlite', '@microsoft/copilot-sdk'],
  sourcemap: !production,
  minify: production,
  logLevel: 'warning',
};

// S-37: the Claude Agent SDK's JS (ESM, uses import.meta.url) bundled as
// CJS into its own file, loaded on the first Claude Code session. Its CLI
// binary (@anthropic-ai/claude-agent-sdk-<platform>) is never bundled: the
// provider always passes the user's `claude` CLI.
/** @type {import('esbuild').BuildOptions} */
const claudeSdkOptions = {
  ...options,
  entryPoints: { claudeAgentSdk: 'src/providers/claude/sdkBundle.ts' },
  external: [],
  sourcemap: false,
  define: { 'import.meta.url': '__agentdeskImportMetaUrl' },
  banner: { js: "const __agentdeskImportMetaUrl = require('url').pathToFileURL(__filename).href;" },
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
  const claudeCtx = await esbuild.context(claudeSdkOptions);
  await claudeCtx.watch();
} else {
  await Promise.all([esbuild.build(options), esbuild.build(claudeSdkOptions)]);
}
