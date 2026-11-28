// Per-turn git check (S-24): which files in the session's repo did a turn
// create or change, whatever wrote them (an approved edit, a shell `cp`)?
// No vscode import; git and the file system are injected for tests. S-36 and
// S-38 reuse it for SDK agents whose writes bypass file-edit events.
//
// - Before the turn (`snapshotTurn`): `git rev-parse --show-toplevel`, then
//   `git status --porcelain=v1 -z -uall` (paths relative to the repo root,
//   untracked files listed one by one). Each already-dirty file gets a
//   signature: the SHA-256 of its bytes (files up to MAX_HASH_BYTES), else
//   `size:mtime`; a missing file is `deleted`. No repo (or no git) → undefined,
//   and the check is skipped.
// - After the turn (`changesSince`): the same status again. Reported:
//   - a path dirty now but not before (`new` when untracked or added,
//     `deleted` when removed, else `modified`);
//   - a path dirty before whose signature changed (changed again);
//   - a path dirty before and clean now (reverted to HEAD: `modified`).
//   Files ignored by `.gitignore` are not seen (they don't reach GitHub
//   either). Renames report the new path.
// - `headText(repo, rel)`: `git show HEAD:<rel>` for a files-touched
//   baseline; undefined when HEAD has no such file (a new file).

import { createHash } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import * as path from 'node:path';
import { mapLimit } from '../vault/sessionRepo';
import type { GitExec } from './gitExec';

/** Dirty files up to this size are hashed; larger ones use size + mtime. */
export const MAX_HASH_BYTES = 4 * 1024 * 1024;
const CONCURRENCY = 16;

export interface TurnFs {
  /** undefined when it does not exist (or is not a file). */
  stat(file: string): Promise<{ size: number; mtimeMs: number } | undefined>;
  readFile(file: string): Promise<Buffer>;
}

export const nodeTurnFs: TurnFs = {
  async stat(file) {
    try {
      const st = await nodeFs.stat(file);
      return st.isFile() ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  },
  readFile: (file) => nodeFs.readFile(file),
};

export interface TurnChangesDeps {
  readonly git: GitExec;
  readonly fs?: TurnFs;
}

export interface StatusEntry {
  /** Two-letter porcelain code, e.g. `??`, ` M`, `A `, `R `. */
  readonly code: string;
  /** Path relative to the repo root, `/` separators. */
  readonly path: string;
}

export interface TurnSnapshot {
  /** Repo root as git prints it. */
  readonly repo: string;
  /** Dirty files before the turn: relative path → signature. */
  readonly dirty: ReadonlyMap<string, string>;
}

export type TurnChangeKind = 'new' | 'modified' | 'deleted';

export interface TurnChange {
  /** Absolute path. */
  readonly path: string;
  /** Relative to the repo root, `/` separators. */
  readonly relative: string;
  readonly kind: TurnChangeKind;
}

/** Parses `git status --porcelain=v1 -z` output. */
export function parsePorcelainZ(out: string): StatusEntry[] {
  const parts = out.split('\0');
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length < 4) continue;
    const code = part.slice(0, 2);
    entries.push({ code, path: part.slice(3) });
    // Renames and copies are followed by their source path.
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') i++;
  }
  return entries;
}

async function repoRoot(cwd: string, git: GitExec): Promise<string | undefined> {
  try {
    const r = await git(['rev-parse', '--show-toplevel'], cwd);
    const root = r.code === 0 ? r.stdout.trim() : '';
    return root ? path.normalize(root) : undefined;
  } catch {
    return undefined;
  }
}

async function status(repo: string, git: GitExec): Promise<StatusEntry[] | undefined> {
  const r = await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-z', '-uall'], repo);
  return r.code === 0 ? parsePorcelainZ(r.stdout) : undefined;
}

async function signature(file: string, fs: TurnFs): Promise<string> {
  const st = await fs.stat(file);
  if (!st) return 'deleted';
  if (st.size > MAX_HASH_BYTES) return `size:${st.size}:${st.mtimeMs}`;
  try {
    return createHash('sha256')
      .update(await fs.readFile(file))
      .digest('hex');
  } catch {
    return `size:${st.size}:${st.mtimeMs}`;
  }
}

/** The dirty files of the repo around `cwd` before a turn; undefined without a repo. */
export async function snapshotTurn(cwd: string, deps: TurnChangesDeps): Promise<TurnSnapshot | undefined> {
  const fs = deps.fs ?? nodeTurnFs;
  const repo = await repoRoot(cwd, deps.git);
  if (!repo) return undefined;
  const entries = await status(repo, deps.git).catch(() => undefined);
  if (!entries) return undefined;
  const sigs = await mapLimit(entries, CONCURRENCY, (e) => signature(path.join(repo, e.path), fs));
  const dirty = new Map<string, string>(entries.map((e, i) => [e.path, sigs[i]!]));
  return { repo, dirty };
}

/** Files created, changed or deleted since `before` was taken. */
export async function changesSince(before: TurnSnapshot, deps: TurnChangesDeps): Promise<TurnChange[]> {
  const fs = deps.fs ?? nodeTurnFs;
  const entries = await status(before.repo, deps.git).catch(() => undefined);
  if (!entries) return [];
  const out: TurnChange[] = [];
  const now = new Set<string>();
  const sigs = await mapLimit(entries, CONCURRENCY, (e) => signature(path.join(before.repo, e.path), fs));
  for (const [i, e] of entries.entries()) {
    now.add(e.path);
    const abs = path.join(before.repo, e.path);
    const old = before.dirty.get(e.path);
    const sig = sigs[i]!;
    if (old !== undefined && old === sig) continue;
    const kind: TurnChangeKind =
      sig === 'deleted' ? 'deleted' : e.code === '??' || e.code[0] === 'A' || e.code[0] === 'R' ? 'new' : 'modified';
    out.push({ path: abs, relative: e.path, kind });
  }
  for (const rel of before.dirty.keys()) {
    if (now.has(rel)) continue;
    const abs = path.join(before.repo, rel);
    // Clean now: it went back to HEAD (or, untracked before, it was removed).
    const kind: TurnChangeKind = (await fs.stat(abs)) ? 'modified' : 'deleted';
    out.push({ path: abs, relative: rel, kind });
  }
  return out;
}

/** `git show HEAD:<relative>`; undefined when HEAD has no such file. */
export async function headText(repo: string, relative: string, git: GitExec): Promise<string | undefined> {
  try {
    const r = await git(['show', `HEAD:${relative}`], repo);
    return r.code === 0 ? r.stdout : undefined;
  } catch {
    return undefined;
  }
}
