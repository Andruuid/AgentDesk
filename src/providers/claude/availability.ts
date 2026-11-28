// Is a usable `claude` CLI installed (S-37)? No vscode import.
//
// The Claude Code provider runs the Claude Agent SDK against the user's own
// `claude` CLI (Anthropic billing); the .vsix never ships the SDK's bundled
// CLI. Usable = all three:
// 1. Found: on PATH, or at a common install path (the native installer's
//    `~/.local/bin/claude(.exe)`, `~/.claude/local/claude`, npm's global
//    `node_modules/@anthropic-ai/claude-code/bin`, Homebrew). Only native
//    executables: a `claude.cmd` / script shim can't be spawned without a
//    shell on Windows.
// 2. `claude --version` >= MIN_CLAUDE_VERSION.
// 3. Logged in: `claude auth status --json` -> `{ loggedIn: true }`. It reads
//    the local credentials only (~0.4 s here), so no model call and no
//    billing per check.
// Missing / too old / not logged in -> `{ ok: false, reason }`: the provider
// is skipped and the reason goes to the output channel. The account's email
// and org are never read out of the status JSON.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';

/**
 * The oldest CLI this SDK (0.3.332, bundles CLI 2.1.332) is used with. The
 * SDK has no version constant of its own; its option docs name 2.1.261 as
 * the first CLI that knows every launch option it may send, and S-00 ran
 * fine against 2.1.273.
 */
export const MIN_CLAUDE_VERSION = '2.1.261';
const EXEC_TIMEOUT_MS = 10_000;
export const CLAUDE_LOGIN_HINT = 'Run `claude` in a terminal and sign in with `/login`, then start a new session.';
export const CLAUDE_INSTALL_HINT =
  'Install Claude Code (https://docs.anthropic.com/en/docs/claude-code) and sign in, then start a new session.';

export interface ExecResult {
  /** Exit code; null when the process could not run or timed out. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Why it could not run (ENOENT, timeout...). */
  error?: string;
}

export type Exec = (file: string, args: readonly string[]) => Promise<ExecResult>;

export type ClaudeCliStatus =
  { ok: true; executable: string; version: string; authMethod?: string } | { ok: false; reason: string };

export interface AvailabilityDeps {
  exec?: Exec;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  exists?: (file: string) => boolean;
}

/** Runs a file without a shell; never rejects. */
export const execNoShell: Exec = (file, args) =>
  new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        windowsHide: true,
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, ...CLAUDE_QUIET_ENV },
      },
      (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') {
          resolve({ code: null, stdout: String(stdout), stderr: String(stderr), error: err.message });
          return;
        }
        resolve({ code: err ? (err.code as number) : 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Where a `claude` executable may be, in search order (PATH first). Not deduplicated against the disk. */
export function candidatePaths(deps: AvailabilityDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const p = platform === 'win32' ? path.win32 : path.posix;
  const home = deps.home ?? env.USERPROFILE ?? env.HOME ?? '';
  const names = platform === 'win32' ? ['claude.exe'] : ['claude'];
  const pathVar = env.PATH ?? env.Path ?? '';
  const dirs = pathVar.split(platform === 'win32' ? ';' : ':').filter((d) => d.trim());
  const out: string[] = [];
  for (const dir of dirs) for (const n of names) out.push(p.join(dir.trim().replace(/^"|"$/g, ''), n));
  if (home) {
    for (const n of names) out.push(p.join(home, '.local', 'bin', n), p.join(home, '.claude', 'local', n));
  }
  if (platform === 'win32') {
    if (env.APPDATA)
      out.push(p.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'));
  } else {
    out.push('/usr/local/bin/claude', '/opt/homebrew/bin/claude');
  }
  const seen = new Set<string>();
  return out.filter((f) => {
    const k = platform === 'win32' ? f.toLowerCase() : f;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Env vars for every `claude` process AgentDesk starts (availability probes and
 * sessions): no telemetry, no error reports, no other non-essential traffic.
 */
export const CLAUDE_QUIET_ENV: Readonly<Record<string, string>> = {
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
};

/** `2.1.273 (Claude Code)` -> `2.1.273`. */
export function parseVersion(text: string): string | undefined {
  return /(\d+)\.(\d+)\.(\d+)/.exec(text)?.[0];
}

/** Numeric dotted comparison: <0, 0, >0. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Finds the CLI and checks version and login. Never throws. */
export async function checkClaudeCli(deps: AvailabilityDeps = {}): Promise<ClaudeCliStatus> {
  const exec = deps.exec ?? execNoShell;
  const exists = deps.exists ?? isFile;
  const executable = candidatePaths(deps).find(exists);
  if (!executable) return { ok: false, reason: `The \`claude\` CLI was not found on PATH. ${CLAUDE_INSTALL_HINT}` };

  const v = await exec(executable, ['--version']);
  const version = v.code === 0 ? parseVersion(v.stdout) : undefined;
  if (!version) {
    const why = v.error ?? (v.stderr.trim() || `exit code ${v.code}`);
    return { ok: false, reason: `\`${executable} --version\` failed (${firstLine(why)}).` };
  }
  if (compareVersions(version, MIN_CLAUDE_VERSION) < 0) {
    return {
      ok: false,
      reason: `The \`claude\` CLI ${version} at ${executable} is older than ${MIN_CLAUDE_VERSION}, the minimum AgentDesk needs. Run \`claude update\`, then start a new session.`,
    };
  }

  const a = await exec(executable, ['auth', 'status', '--json']);
  let status: { loggedIn?: unknown; authMethod?: unknown } | undefined;
  try {
    status = JSON.parse(a.stdout) as typeof status;
  } catch {
    status = undefined;
  }
  if (status?.loggedIn !== true) {
    const why = status ? 'not logged in' : firstLine(a.error ?? (a.stderr.trim() || `exit code ${a.code}`));
    return { ok: false, reason: `The \`claude\` CLI ${version} is not signed in (${why}). ${CLAUDE_LOGIN_HINT}` };
  }
  return {
    ok: true,
    executable,
    version,
    ...(typeof status.authMethod === 'string' ? { authMethod: status.authMethod } : {}),
  };
}

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0]!.slice(0, 200);
}
