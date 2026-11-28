// Files touched by a session (S-23). Pure: no fs, no vscode.
//
// Stored in the session front-matter as `filesTouched: [...]` (vault format
// v1 field, S-19), persisted with the session at turn end:
//
// - a file inside the session `cwd` is stored relative to it, with `/`
//   separators (`src/checkout.ts`), so the entry survives a moved repo or
//   worktree and reads the same on every OS;
// - a file outside `cwd` (or a session without a known cwd) is stored as
//   its absolute path.
//
// Paths are deduplicated by their comparable form (`pathKey`: normalized,
// case-insensitive on Windows and macOS), in first-touched order. Readers
// tolerate anything: an entry that is not a string or is empty is skipped.

import * as path from 'node:path';
import { pathKey } from '../vault/sessionRepo';

export interface TouchedFile {
  /** Absolute path (undefined: a relative entry and no cwd to resolve it against). */
  readonly path: string | undefined;
  /** Front-matter form: relative to cwd with `/`, else absolute. */
  readonly stored: string;
  /** Shown in chips and pickers: the stored form with the platform's separators. */
  readonly label: string;
}

/** The front-matter form of `abs` for a session running in `cwd`. */
export function storedPath(abs: string, cwd: string | undefined, p: path.PlatformPath = path): string {
  if (!cwd) return abs;
  const rel = p.relative(cwd, abs);
  if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return abs;
  return rel.split(p.sep).join('/');
}

/** The absolute path of a front-matter entry; undefined for a relative entry without cwd. */
export function resolveStoredPath(
  stored: string,
  cwd: string | undefined,
  p: path.PlatformPath = path,
): string | undefined {
  if (p.isAbsolute(stored)) return p.normalize(stored);
  return cwd ? p.resolve(cwd, stored) : undefined;
}

/** The deduplicated files-touched list of one session. */
export class TouchedFiles {
  private readonly files: TouchedFile[] = [];
  private readonly keys = new Set<string>();

  constructor(
    stored: readonly unknown[],
    private readonly cwd: string | undefined,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    for (const s of stored) {
      if (typeof s !== 'string' || !s.trim()) continue;
      this.push(resolveStoredPath(s, cwd, this.pathApi), s);
    }
  }

  private get pathApi(): path.PlatformPath {
    return this.platform === 'win32' ? path.win32 : path.posix;
  }

  /** Adds an absolute path; false when it (or the same path in other case on Windows) is already listed. */
  add(abs: string): boolean {
    return this.push(this.pathApi.normalize(abs), storedPath(abs, this.cwd, this.pathApi));
  }

  /** True when `abs` is listed. */
  has(abs: string): boolean {
    return this.keys.has(this.key(abs, abs));
  }

  list(): readonly TouchedFile[] {
    return this.files;
  }

  /** The front-matter value. */
  stored(): string[] {
    return this.files.map((f) => f.stored);
  }

  private push(abs: string | undefined, stored: string): boolean {
    const key = this.key(abs, stored);
    if (this.keys.has(key)) return false;
    this.keys.add(key);
    const label = this.platform === 'win32' ? stored.replace(/\//g, '\\') : stored;
    this.files.push({ path: abs, stored, label });
    return true;
  }

  private key(abs: string | undefined, stored: string): string {
    return abs ? pathKey(abs, this.platform) : `rel:${pathKey(stored, this.platform)}`;
  }
}
