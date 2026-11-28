// Path policy for agent tools (S-22). No vscode import; reused by the SDK
// providers (S-36, S-38) to decide reads/writes AgentDesk itself gates.
//
// Roots: reads are allowed under the session `cwd` and its `extraReadDirs`
// (S-20 passes the item's vault `context/` folder); writes only under
// `cwd`, never into the read-only extra dirs (the vault).
//
// Rules, in order:
// 1. A path with a `..` segment is denied outright (no traversal games,
//    even when it would normalize back inside a root).
// 2. A relative path is taken relative to `cwd` (the first read root).
// 3. The real path is resolved (symlinks and junctions followed); for a
//    path that does not exist yet (a new file), the nearest existing
//    ancestor is resolved and the rest appended. Roots are resolved too.
// 4. The real path must be inside a real root. Comparison is case- and
//    separator-insensitive on Windows and macOS (`pathKey`).
//
// So a symlink or junction inside the worktree that points outside it is
// denied, while one that points to another allowed root is fine.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { pathKey } from '../vault/sessionRepo';

export interface PathPolicyOptions {
  /** Allowed for reads; the first one is the base of relative paths (the session cwd). */
  readRoots: readonly string[];
  /** Allowed for writes (a subset of the read roots: the session cwd). */
  writeRoots: readonly string[];
  /** Real-path resolver; `fs.realpath` by default. Throws ENOENT for a missing path. */
  realpath?: (p: string) => Promise<string>;
  platform?: NodeJS.Platform;
}

export type PathAccess = 'read' | 'write';

export type PathDecision =
  | {
      ok: true;
      /** The real absolute path to use. */
      path: string;
      /** The real root it is under. */
      root: string;
      /** `path` relative to `root`, with forward slashes ('' for the root itself). */
      relative: string;
      /** False when the path (or its last segment) does not exist yet. */
      exists: boolean;
    }
  | { ok: false; reason: string };

export class PathPolicy {
  private readonly realpath: (p: string) => Promise<string>;
  private readonly platform: NodeJS.Platform;
  private realRoots: Promise<{ read: string[]; write: string[] }> | undefined;

  constructor(private readonly o: PathPolicyOptions) {
    if (!o.readRoots.length) throw new Error('PathPolicy needs at least one read root.');
    this.realpath = o.realpath ?? ((p) => fs.realpath(p));
    this.platform = o.platform ?? process.platform;
  }

  /** The base for relative paths (the session cwd). */
  get cwd(): string {
    return this.o.readRoots[0]!;
  }

  get readRoots(): readonly string[] {
    return this.o.readRoots;
  }

  async resolve(input: string, access: PathAccess = 'read'): Promise<PathDecision> {
    const raw = (input ?? '').trim();
    if (!raw) return { ok: false, reason: 'denied: no path given' };
    if (raw.includes('\0')) return { ok: false, reason: 'denied: invalid path' };
    if (hasDotDot(raw)) return { ok: false, reason: `denied: "${raw}" contains ".." (path traversal is not allowed)` };
    const absolute = path.resolve(this.cwd, raw);
    const roots = await this.roots();
    const allowed = access === 'write' ? roots.write : roots.read;
    let real: string;
    let exists: boolean;
    try {
      ({ real, exists } = await this.realOf(absolute));
    } catch (err) {
      return { ok: false, reason: `denied: ${raw} could not be resolved (${errText(err)})` };
    }
    for (const root of allowed) {
      const rel = inside(real, root, this.platform);
      if (rel !== undefined) return { ok: true, path: real, root, relative: rel, exists };
    }
    const where = access === 'write' ? 'the session folder' : 'the session folder or its context folders';
    return { ok: false, reason: `denied: ${raw} is outside ${where}` };
  }

  private roots(): Promise<{ read: string[]; write: string[] }> {
    this.realRoots ??= (async () => {
      const real = async (r: string): Promise<string | undefined> => {
        try {
          return await this.realpath(path.resolve(r));
        } catch {
          return undefined; // A missing root allows nothing.
        }
      };
      const read = (await Promise.all(this.o.readRoots.map(real))).filter((r): r is string => !!r);
      const write = (await Promise.all(this.o.writeRoots.map(real))).filter((r): r is string => !!r);
      return { read, write };
    })();
    return this.realRoots;
  }

  /** Real path of `p`; for a missing path, the real nearest ancestor plus the rest. */
  private async realOf(p: string): Promise<{ real: string; exists: boolean }> {
    const rest: string[] = [];
    let current = p;
    for (;;) {
      try {
        const real = await this.realpath(current);
        return { real: rest.length ? path.join(real, ...rest.reverse()) : real, exists: rest.length === 0 };
      } catch (err) {
        if (!isNotFound(err)) throw err;
        const parent = path.dirname(current);
        if (parent === current) throw err;
        rest.push(path.basename(current));
        current = parent;
      }
    }
  }
}

/** True when any segment of `p` is `..` (either separator). */
export function hasDotDot(p: string): boolean {
  return p.split(/[\\/]+/).some((s) => s === '..');
}

/**
 * `child` relative to `root` (forward slashes, '' for the root itself) when
 * it is the root or inside it; undefined otherwise. Case- and
 * separator-insensitive where the platform's file system is.
 */
export function inside(child: string, root: string, platform: NodeJS.Platform = process.platform): string | undefined {
  const c = pathKey(child, platform).replace(/\\/g, '/');
  const r = pathKey(root, platform).replace(/\\/g, '/');
  if (c === r) return '';
  const prefix = r.endsWith('/') ? r : `${r}/`;
  if (!c.startsWith(prefix)) return undefined;
  // Slice the original (not lowercased) path so names keep their case.
  return path.normalize(child).replace(/\\/g, '/').slice(prefix.length);
}

function isNotFound(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null && 'code' in err ? (err as { code: unknown }).code : '';
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
