// Runs the `git` CLI. No vscode import. Later git slices (S-27 ff.) reuse it.

import { execFile } from 'node:child_process';

export interface GitResult {
  /** Process exit code (0 = success). */
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs `git <args>` in `cwd`. Rejects with GitNotFoundError when git isn't on PATH. */
export type GitExec = (args: readonly string[], cwd: string) => Promise<GitResult>;

export class GitNotFoundError extends Error {
  constructor() {
    super('git not found');
    this.name = 'GitNotFoundError';
  }
}

// Variables that would make git ignore `cwd` and look at another repo.
const REPO_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CEILING_DIRECTORIES'];

/** Default GitExec over `execFile` (no shell). Non-zero exit codes resolve, they don't reject. */
export const runGit: GitExec = (args, cwd) => execGit(args, cwd, 15_000);

/** runGit with a longer timeout, for commands that check out files (`worktree add`, S-28). */
export function gitWithTimeout(timeoutMs: number): GitExec {
  return (args, cwd) => execGit(args, cwd, timeoutMs);
}

function execGit(args: readonly string[], cwd: string, timeout: number): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    for (const key of REPO_ENV) delete env[key];
    execFile(
      'git',
      [...args],
      { cwd, env, windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(new GitNotFoundError());
          return;
        }
        if (err && typeof err.code !== 'number') {
          reject(err);
          return;
        }
        resolve({ code: err ? (err.code as number) : 0, stdout, stderr });
      },
    );
  });
}
