// S-43 AC3: no telemetry package ships with AgentDesk.
// What ships is (a) the production dependency tree (the Copilot SDK and its
// deps come from node_modules, see .vscodeignore) and (b) every package that
// esbuild/Vite bundle into dist/, which includes devDependencies imported by
// shipped source (the Claude Agent SDK's JS, React, markdown-it, ...). This
// script walks package-lock.json from both roots and fails on a known
// telemetry/analytics package, then scans dist/ for telemetry endpoints.
// Run: node scripts/check-telemetry.mjs
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(readFileSync(path.join(root, 'package-lock.json'), 'utf8')).packages;

/** Package names (exact or prefix ending in `/`) that report usage or errors. */
const TELEMETRY = [
  'applicationinsights',
  '@vscode/extension-telemetry',
  'vscode-extension-telemetry',
  '@microsoft/applicationinsights-',
  '@microsoft/1ds-',
  'posthog-node',
  'posthog-js',
  '@segment/',
  'analytics-node',
  '@sentry/',
  'mixpanel',
  'mixpanel-browser',
  '@amplitude/',
  'amplitude-js',
  'statsig-node',
  '@statsig/',
  '@datadog/',
  'dd-trace',
  '@bugsnag/',
  'rollbar',
  'newrelic',
  '@honeycombio/',
  '@opentelemetry/sdk-',
  '@opentelemetry/exporter-',
  '@opentelemetry/auto-instrumentations-node',
];
/**
 * Allowed on purpose. `@opentelemetry/api` (pulled in by @anthropic-ai/sdk,
 * bundled with the Claude Agent SDK's JS) is the API surface only: without a
 * registered SDK and exporter, which nothing here installs, every call is a
 * no-op and nothing leaves the machine.
 */
const ALLOWED = new Set(['@opentelemetry/api']);

const isTelemetry = (name) =>
  !ALLOWED.has(name) && TELEMETRY.some((t) => (t.endsWith('/') || t.endsWith('-') ? name.startsWith(t) : name === t));

/** Bare imports in shipped source (tests excluded) → package names. */
function importedPackages() {
  const names = new Set();
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.(test|testkit)\.tsx?$/.test(e.name)) {
        const src = readFileSync(p, 'utf8');
        for (const m of src.matchAll(/(?:from\s+|import\(\s*|require\(\s*)['"]([^'".][^'"]*)['"]/g)) {
          const spec = m[1];
          if (spec.startsWith('node:') || spec === 'vscode') continue;
          names.add(spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
        }
      }
    }
  };
  walk(path.join(root, 'src'));
  walk(path.join(root, 'webview-ui', 'src'));
  return names;
}

/** Resolves `name` from the package at lock key `from` the way Node does. */
function resolve(from, name) {
  let dir = from;
  for (;;) {
    const key = (dir ? `${dir}/` : '') + `node_modules/${name}`;
    if (lock[key]) return key;
    if (!dir) return undefined;
    const i = dir.lastIndexOf('/node_modules/');
    dir = i < 0 ? '' : dir.slice(0, i);
  }
}

const roots = new Set([...Object.keys(pkg.dependencies ?? {}), ...importedPackages()]);
const seen = new Map(); // lock key → path of names that led there
const queue = [];
for (const name of roots) {
  const key = resolve('', name);
  if (!key) {
    console.error(`check-telemetry: ${name} is imported but not in package-lock.json`);
    process.exit(1);
  }
  queue.push([key, [name]]);
}
while (queue.length) {
  const [key, via] = queue.shift();
  if (seen.has(key)) continue;
  seen.set(key, via);
  const entry = lock[key];
  const deps = { ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies };
  for (const name of Object.keys(deps)) {
    const child = resolve(key, name);
    if (child) queue.push([child, [...via, name]]);
  }
}

const problems = [];
for (const [key, via] of seen) {
  const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  if (isTelemetry(name)) problems.push(`telemetry package ${name} (via ${via.join(' > ')})`);
}

// Endpoints of common telemetry services in the bundles that ship.
const ENDPOINTS = [
  'dc.services.visualstudio.com',
  'applicationinsights.azure.com',
  'browser.events.data.microsoft.com',
  'sentry.io',
  'i.posthog.com',
  'api.mixpanel.com',
  'api.segment.io',
  'api.amplitude.com',
  'statsigapi.net',
  'datadoghq.com',
  'notify.bugsnag.com',
];
const dist = path.join(root, 'dist');
if (existsSync(dist)) {
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs|html)$/.test(e.name) && statSync(p).size < 64 * 1024 * 1024) {
        const text = readFileSync(p, 'utf8');
        for (const host of ENDPOINTS) {
          if (text.includes(host)) problems.push(`telemetry endpoint ${host} in ${path.relative(root, p)}`);
        }
      }
    }
  };
  walk(dist);
}

if (problems.length) {
  console.error(`check-telemetry: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`);
  process.exit(1);
}
console.log(`check-telemetry: ${seen.size} shipped packages, no telemetry.`);
