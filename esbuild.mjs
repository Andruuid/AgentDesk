// Bundles the extension host code into one CommonJS file.
// Later slices add entries here (search worker in S-31); the webview
// package is built by Vite from webview-ui/ (S-05).
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** @type {import('esbuild').BuildOptions} */
const options = {
  entryPoints: { extension: 'src/extension.ts' },
  outdir: 'dist',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  // S-35: the Copilot SDK finds its per-platform runtime package
  // (@microsoft/copilot-sdk-<platform>) next to itself in node_modules, so it
  // is loaded from there at runtime, not bundled (.vscodeignore ships it).
  external: ['vscode', '@microsoft/copilot-sdk'],
  sourcemap: !production,
  minify: production,
  logLevel: 'warning',
};

if (watch) {
  const ctx = await esbuild.context(options);
  await ctx.watch();
} else {
  await esbuild.build(options);
}
