// Branches of a project repo (S-28; S-30 adds checkout). No vscode import.
//
// `createBranch` makes a branch from HEAD without checking it out
// (`git branch <name>`); a branch that already exists is linked, not
// touched. Failures carry git's own message (GitCommandError).

import type { GitExec, GitResult } from './gitExec';

/** A git command failed; `message` is git's first error line. */
export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly result: GitResult,
  ) {
    super(message);
    this.name = 'GitCommandError';
  }
}

/** git's error text without the `fatal: ` / `error: ` prefixes, or the exit code. */
export function gitErrorText(r: GitResult): string {
  const lines = r.stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.replace(/^(fatal|error):\s*/i, ''));
  return lines.join(' ') || r.stdout.trim().split(/\r?\n/, 1)[0] || `git exited with code ${r.code}`;
}

export async function branchExists(git: GitExec, repo: string, name: string): Promise<boolean> {
  const r = await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], repo);
  return r.code === 0;
}

export interface BranchResult {
  readonly name: string;
  /** False when the branch already existed and was only linked. */
  readonly created: boolean;
}

/** Creates `name` at HEAD without checkout; an existing branch is left as it is. */
export async function createBranch(git: GitExec, repo: string, name: string): Promise<BranchResult> {
  if (name.startsWith('-')) throw new Error(`"${name}" is not a valid branch name.`);
  if (await branchExists(git, repo, name)) return { name, created: false };
  const r = await git(['branch', name], repo);
  if (r.code !== 0) {
    // Another process may have created it between the check and now.
    if (await branchExists(git, repo, name)) return { name, created: false };
    throw new GitCommandError(`Could not create branch ${name}: ${gitErrorText(r)}`, r);
  }
  return { name, created: true };
}
