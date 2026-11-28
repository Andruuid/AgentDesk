// Packages a platform-specific .vsix for the machine it runs on (S-43).
// The Copilot SDK ships its per-platform runtime from node_modules
// (`@microsoft/copilot-sdk-<platform>`, see .vscodeignore), and npm installs
// only the current platform's package, so a .vsix is valid only for the OS and
// CPU it was built on. `vsce package --target` marks it that way; the
// Marketplace then serves each user the matching file.
// Run: node scripts/package.mjs [--target <vsce-target>] [other vsce args]
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const TARGETS = {
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'darwin-x64': 'darwin-x64',
  'darwin-arm64': 'darwin-arm64',
};

/** vsce target for this machine; musl Linux (Alpine) is `alpine-<arch>`. */
function currentTarget() {
  const key = `${process.platform}-${process.arch}`;
  const target = TARGETS[key];
  if (!target) throw new Error(`No vsce target for ${key}.`);
  if (process.platform === 'linux') {
    const glibc = process.report?.getReport().header.glibcVersionRuntime;
    if (!glibc) return `alpine-${process.arch}`;
  }
  return target;
}

const args = process.argv.slice(2);
const explicit = args.indexOf('--target');
const target = explicit >= 0 ? args[explicit + 1] : currentTarget();
const rest = explicit >= 0 ? args.filter((_, i) => i !== explicit && i !== explicit + 1) : args;

// The SDK's runtime package for the target must be installed, or the .vsix
// would ship without a working Copilot SDK (it would fall back to vscode.lm).
const sdkPlatform = target.replace(/^alpine-/, 'linuxmusl-');
if (!existsSync(`node_modules/@microsoft/copilot-sdk-${sdkPlatform}/package.json`)) {
  console.error(
    `node_modules/@microsoft/copilot-sdk-${sdkPlatform} is missing: package on a ${target} machine ` +
      '(npm installs only the current platform runtime).',
  );
  process.exit(1);
}

// On Linux npm installs both the glibc and the musl runtime (the packages
// declare no libc), so the allow-list line for "every runtime package" is
// narrowed to this target's one in a generated copy of .vscodeignore.
const RUNTIME_LINE = '!node_modules/@microsoft/copilot-sdk-*/**';
const ignore = readFileSync('.vscodeignore', 'utf8');
if (!ignore.split(/\r?\n/).includes(RUNTIME_LINE)) {
  console.error(`.vscodeignore has no "${RUNTIME_LINE}" line to narrow to ${sdkPlatform}.`);
  process.exit(1);
}
mkdirSync('out', { recursive: true });
const ignoreFile = `out/vscodeignore.${target}`;
writeFileSync(ignoreFile, ignore.replace(RUNTIME_LINE, `!node_modules/@microsoft/copilot-sdk-${sdkPlatform}/**`));

const vsce = createRequire(import.meta.url).resolve('@vscode/vsce/vsce');
console.log(`vsce package --target ${target} --ignoreFile ${ignoreFile}`);
const r = spawnSync(process.execPath, [vsce, 'package', '--target', target, '--ignoreFile', ignoreFile, ...rest], {
  stdio: 'inherit',
});
process.exit(r.status ?? 1);
