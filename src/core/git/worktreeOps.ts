// Git worktrees for work items (S-28). No vscode import.
//
// Layout: `<worktreeRoot>/<project-slug>/<item-folder>` with worktreeRoot
// from `agentdesk.worktreeRoot` (default `C:\AgentDeskWorktrees` on Windows,
// `~/AgentDeskWorktrees` elsewhere). The path is stored as `worktree` in
// item.md; S-20 uses it as the session cwd.
//
// Refused before git runs: a target inside the vault (worktree files would
// land in the vault; compared case/separator-insensitively on Windows), and
// on Windows a target so long that files inside it would pass the 260-char
// MAX_PATH limit while `core.longpaths` is off. git's own "Filename too
// long" gets the same hint. Everything else (branch checked out in another
// worktree, folder not empty) shows git's message.

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { GitCommandError, gitErrorText } from './branchOps';
import type { GitExec } from './gitExec';
import { isSameOrUnder } from './gitGuard';

export const WINDOWS_MAX_PATH = 260;
/** Room left for paths inside the worktree (`src/…/file.ts`). */
export const LONG_PATH_MARGIN = 80;

export const LONG_PATHS_HINT =
  'Run `git config --global core.longpaths true` or choose a shorter agentdesk.worktreeRoot.';

export type WorktreeErrorCode = 'inside-vault' | 'long-path';

export class WorktreeError extends Error {
  constructor(
    readonly code: WorktreeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorktreeError';
  }
}

export function defaultWorktreeRoot(platform: NodeJS.Platform = process.platform, home: string = os.homedir()): string {
  return platform === 'win32' ? 'C:\\AgentDeskWorktrees' : path.posix.join(home, 'AgentDeskWorktrees');
}

/** The setting's value (`~` expanded), or the default when empty. */
export function resolveWorktreeRoot(
  setting: string | undefined,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const lib = platform === 'win32' ? path.win32 : path.posix;
  const value = setting?.trim();
  if (!value) return defaultWorktreeRoot(platform, home);
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return lib.join(home, value.slice(2));
  return lib.resolve(value);
}

export function worktreePath(
  root: string,
  projectSlug: string,
  itemFolder: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return (platform === 'win32' ? path.win32 : path.posix).join(root, projectSlug, itemFolder);
}

/** Throws WorktreeError when `root` is the vault or inside it. */
export function assertRootOutsideVault(
  root: string,
  vaultRoot: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isSameOrUnder(root, vaultRoot, platform)) {
    throw new WorktreeError(
      'inside-vault',
      `The worktree folder ${root} is inside the vault ${vaultRoot}. Set agentdesk.worktreeRoot to a folder outside the vault.`,
    );
  }
}

export interface WorktreeTargetCheck {
  readonly vaultRoot: string;
  /** `core.longpaths` of the repo; long Windows paths are fine when true. */
  readonly longPaths: boolean;
  readonly platform?: NodeJS.Platform;
}

/** Throws WorktreeError for a target inside the vault or too close to MAX_PATH. */
export function checkWorktreeTarget(target: string, check: WorktreeTargetCheck): void {
  const platform = check.platform ?? process.platform;
  assertRootOutsideVault(target, check.vaultRoot, platform);
  if (platform === 'win32' && !check.longPaths && target.length > WINDOWS_MAX_PATH - LONG_PATH_MARGIN) {
    throw new WorktreeError(
      'long-path',
      `The worktree path is ${target.length} characters long; files inside it would pass the Windows ` +
        `${WINDOWS_MAX_PATH}-character limit. ${LONG_PATHS_HINT}`,
    );
  }
}

/** `core.longpaths` as git sees it in `repo` (false when unset). */
export async function longPathsEnabled(git: GitExec, repo: string): Promise<boolean> {
  const r = await git(['config', '--bool', '--get', 'core.longpaths'], repo);
  return r.code === 0 && r.stdout.trim() === 'true';
}

export interface AddWorktreeOptions {
  readonly vaultRoot: string;
  readonly platform?: NodeJS.Platform;
}

/**
 * `git worktree add <target> <branch>` in `repo`, after the checks above.
 * The branch must exist. Parent folders are created.
 */
export async function addWorktree(
  git: GitExec,
  repo: string,
  target: string,
  branch: string,
  opts: AddWorktreeOptions,
): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const longPaths = platform === 'win32' ? await longPathsEnabled(git, repo) : true;
  checkWorktreeTarget(target, { vaultRoot: opts.vaultRoot, longPaths, platform });
  await fs.mkdir(path.dirname(target), { recursive: true });
  const r = await git(['worktree', 'add', target, branch], repo);
  if (r.code === 0) return;
  const text = gitErrorText(r);
  if (/filename too long|path too long/i.test(text)) {
    throw new WorktreeError('long-path', `git could not create the worktree: ${text}. ${LONG_PATHS_HINT}`);
  }
  throw new GitCommandError(`Could not create the worktree ${target}: ${text}`, r);
}
