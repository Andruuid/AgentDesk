// Repo-local context folder (S-27, build prompt section 8).
//
// Creates `.agentdesk-context/` in a repo's root and lists it in the repo's
// local exclude file (`<git common dir>/info/exclude`, shared by all
// worktrees, never committed). `.gitignore` is never read or written.
// No vscode import.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { atomicWrite } from '../vault/atomicWrite';
import type { GitExec } from './gitExec';

export const REPO_CONTEXT_DIR = '.agentdesk-context';
/** The line added to `info/exclude`: anchored to the repo root, folders only. */
export const REPO_CONTEXT_EXCLUDE_ENTRY = `/${REPO_CONTEXT_DIR}/`;

export class NotAGitRepoError extends Error {
  constructor(readonly dir: string) {
    super(`Not inside a git work tree: ${dir}`);
    this.name = 'NotAGitRepoError';
  }
}

/** Top-level folder of the work tree containing `dir`; undefined when `dir` isn't in one. */
export async function repoTopLevel(git: GitExec, dir: string): Promise<string | undefined> {
  const r = await git(['rev-parse', '--show-toplevel'], dir).catch(() => undefined);
  const top = r?.code === 0 ? r.stdout.trim() : '';
  return top ? path.resolve(top) : undefined;
}

/**
 * Path of the local exclude file for the repo at `topLevel`. Uses the common
 * git dir, so a linked worktree writes to the main repo's `info/exclude`
 * (git reads only that one). Relative output is resolved against `topLevel`.
 */
export async function localExcludeFile(git: GitExec, topLevel: string): Promise<string> {
  const r = await git(['rev-parse', '--git-common-dir'], topLevel);
  const dir = r.code === 0 ? r.stdout.trim() : '';
  if (!dir) throw new NotAGitRepoError(topLevel);
  return path.join(path.resolve(topLevel, dir), 'info', 'exclude');
}

const EQUIVALENT = new Set([
  REPO_CONTEXT_EXCLUDE_ENTRY,
  `/${REPO_CONTEXT_DIR}`,
  `${REPO_CONTEXT_DIR}/`,
  REPO_CONTEXT_DIR,
]);

/** True when `content` (an exclude file) already excludes the context folder. CRLF tolerated. */
export function hasContextExclude(content: string): boolean {
  return content.split(/\r?\n/).some((line) => EQUIVALENT.has(line.trim()));
}

/**
 * `content` with the entry appended, or undefined when it is already there.
 * Keeps the file's line ending style (CRLF if it uses CRLF) and adds a
 * newline first when the last line has none.
 */
export function withContextExclude(content: string): string | undefined {
  if (hasContextExclude(content)) return undefined;
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const sep = content === '' || content.endsWith('\n') ? '' : eol;
  return `${content}${sep}${REPO_CONTEXT_EXCLUDE_ENTRY}${eol}`;
}

export interface RepoContextResult {
  readonly topLevel: string;
  /** The created (or existing) `.agentdesk-context` folder. */
  readonly folder: string;
  readonly excludeFile: string;
  /** False when the exclude entry was already present. */
  readonly added: boolean;
}

/**
 * Creates `.agentdesk-context/` in the root of the repo containing `dir` and
 * adds it to the local exclude file (once). Throws NotAGitRepoError outside
 * a work tree.
 */
export async function createRepoLocalContext(git: GitExec, dir: string): Promise<RepoContextResult> {
  const topLevel = await repoTopLevel(git, dir);
  if (!topLevel) throw new NotAGitRepoError(dir);
  const excludeFile = await localExcludeFile(git, topLevel);

  // Exclude first, so the folder never shows up untracked in between.
  let current = '';
  try {
    current = await fs.readFile(excludeFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const next = withContextExclude(current);
  if (next !== undefined) {
    await fs.mkdir(path.dirname(excludeFile), { recursive: true });
    await atomicWrite(excludeFile, next);
  }

  const folder = path.join(topLevel, REPO_CONTEXT_DIR);
  await fs.mkdir(folder, { recursive: true });
  return { topLevel, folder, excludeFile, added: next !== undefined };
}
