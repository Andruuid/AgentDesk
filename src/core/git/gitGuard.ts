// Git-guard (spec section 3 + 8): the vault must never be inside a git work
// tree or under a project repo path. No vscode import; the UI side is
// src/ui/features/vaultGuard.ts.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { GitNotFoundError, runGit, type GitExec } from './gitExec';

export type GuardResult =
  | { readonly ok: true; readonly checkedPath: string }
  | {
      readonly ok: false;
      readonly code: 'inside-work-tree' | 'under-project-repo' | 'git-not-found' | 'git-error';
      /** Human-readable reason, shown in the UI and in VaultLockedError. */
      readonly message: string;
      /** The repo root that contains the vault, when known. */
      readonly repoRoot?: string;
      /** The existing folder that was actually tested (vault or nearest ancestor). */
      readonly checkedPath: string;
    };

export interface GuardOptions {
  /** Project repo paths (`repos[]` of every project.md). */
  readonly repoPaths?: readonly string[];
  readonly exec?: GitExec;
  readonly platform?: NodeJS.Platform;
}

/**
 * Checks whether `vaultPath` is a safe place for the vault. Never creates
 * anything. Fails closed: anything unexpected from git locks the vault.
 */
export async function checkVaultPath(vaultPath: string, options: GuardOptions = {}): Promise<GuardResult> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? runGit;
  const vault = path.resolve(vaultPath);

  for (const repo of options.repoPaths ?? []) {
    if (!repo.trim()) continue;
    if (isSameOrUnder(vault, repo, platform)) {
      return {
        ok: false,
        code: 'under-project-repo',
        message: `The vault ${vault} is inside the project repo ${repo}.`,
        repoRoot: repo,
        checkedPath: vault,
      };
    }
  }

  const checkedPath = await nearestExistingDir(vault);
  try {
    const inside = await exec(['rev-parse', '--is-inside-work-tree'], checkedPath);
    if (inside.code !== 0) {
      if (/not a git repository/i.test(inside.stderr)) return { ok: true, checkedPath };
      // "dubious ownership" and the like mean there IS a repo we can't inspect.
      return {
        ok: false,
        code: 'git-error',
        message: `git could not check the vault folder: ${firstLine(inside.stderr) || `exit code ${inside.code}`}`,
        checkedPath,
      };
    }
    // "false" e.g. inside a .git directory: not a work tree, nothing there is committed.
    if (inside.stdout.trim() !== 'true') return { ok: true, checkedPath };
    const top = await exec(['rev-parse', '--show-toplevel'], checkedPath);
    const topPath = top.code === 0 ? top.stdout.trim() : '';
    const repoRoot = topPath ? path.resolve(topPath) : checkedPath;
    return {
      ok: false,
      code: 'inside-work-tree',
      message: `The vault ${vault} is inside the git repository ${repoRoot}.`,
      repoRoot,
      checkedPath,
    };
  } catch (err) {
    if (err instanceof GitNotFoundError) {
      return {
        ok: false,
        code: 'git-not-found',
        message:
          'git not found: cannot verify that the vault is outside a git repository. Install git and add it to PATH.',
        checkedPath,
      };
    }
    return { ok: false, code: 'git-error', message: `git failed: ${firstLine(err)}`, checkedPath };
  }
}

/** Normalizes for comparison: absolute, no trailing separator; on Windows `/`→`\` and lower case. */
export function normalizeForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  let out = lib.resolve(platform === 'win32' ? p.replace(/\//g, '\\') : p);
  const root = lib.parse(out).root;
  while (out.length > root.length && (out.endsWith(lib.sep) || out.endsWith('/'))) out = out.slice(0, -1);
  return platform === 'win32' ? out.toLowerCase() : out;
}

/** True if `child` equals `parent` or lies below it. */
export function isSameOrUnder(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const c = normalizeForCompare(child, platform);
  const p = normalizeForCompare(parent, platform);
  if (c === p) return true;
  const sep = platform === 'win32' ? '\\' : '/';
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** The path itself if it is an existing directory, else the closest existing ancestor directory. */
export async function nearestExistingDir(p: string): Promise<string> {
  let current = path.resolve(p);
  for (;;) {
    try {
      if ((await fs.stat(current)).isDirectory()) return current;
    } catch {
      // missing: go up
    }
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return (msg.split(/\r?\n/, 1)[0] ?? msg).trim();
}
