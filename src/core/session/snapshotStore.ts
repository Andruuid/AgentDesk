// Pre-edit snapshots for files-touched diffs (S-23). No vscode import; the
// file operations are injected (`SnapshotFs`) for tests.
//
// Layout (format v1, outside the vault, in VS Code's global storage):
//
//   <globalStorage>/snapshots/<sessionDir>/index.json
//   <globalStorage>/snapshots/<sessionDir>/blobs/<sha256>.txt
//
// - `<sessionDir>` is the session id when it is a safe folder name
//   (`[A-Za-z0-9._-]`, ≤ 100 chars, the normal case: a UUID), else
//   `id-<sha256 of the id, 32 hex>`.
// - `index.json`: `{ "version": 1, "files": [ { "path": "<absolute>",
//   "baseline": "new" | "<sha256>", "source": "edit", "at": "<ISO>" } ] }`.
//   One entry per file (compared with `pathKey`, case-insensitive on
//   Windows). `"new"` = the file did not exist before the session touched
//   it: its diff is against empty. `source` says where the baseline came
//   from: `edit` (the before-content of the first edit) or, S-36, `git`
//   (`git HEAD`, core/git/headBaseline.ts) for writes reported only
//   afterwards or made through a shell (S-24's per-turn check); the diff
//   title says which.
// - `blobs/<sha256>.txt`: the exact before-text (UTF-8), content-addressed
//   within the session, so equal baselines are stored once. A blob is
//   written before the index entry that names it.
//
// The first baseline per file per session wins: later edits never replace
// it, so the diff always shows "before the session" vs. now. A session is
// live in one window only (several-windows rule 2), so each index has one
// writer; writes per session are serialized here and atomic (temp + rename).
// An unreadable index is treated as empty (warned) and rewritten on the next
// baseline. Readers tolerate unknown fields and entries. Retention (deleting
// old sessions' snapshots) is in the backlog.

import { createHash } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import * as path from 'node:path';
import { atomicWrite } from '../vault/atomicWrite';
import { pathKey } from '../vault/sessionRepo';

export const SNAPSHOT_FORMAT_VERSION = 1;

/** Marks a file the session created: its baseline is empty. */
export const NEW_FILE = 'new' as const;
export type BaselineInput = { readonly text: string } | typeof NEW_FILE;

export type BaselineSource = 'edit' | 'git';

/** S-36: `source` says where it came from (`edit` = before the session's first edit; `git` = `git HEAD`). */
export type Baseline = { kind: 'new'; source: BaselineSource } | { kind: 'text'; text: string; source: BaselineSource };

export interface SnapshotEntry {
  /** Absolute path of the touched file. */
  path: string;
  baseline: 'new' | string;
  source: BaselineSource | string;
  at: string;
}

export interface SnapshotFs {
  /** File text, or undefined when it does not exist. */
  readText(file: string): Promise<string | undefined>;
  /** Writes atomically; creates the parent folders. */
  writeText(file: string, data: string): Promise<void>;
  exists(file: string): Promise<boolean>;
}

export const nodeSnapshotFs: SnapshotFs = {
  async readText(file) {
    try {
      return await nodeFs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  },
  async writeText(file, data) {
    await nodeFs.mkdir(path.dirname(file), { recursive: true });
    await atomicWrite(file, data);
  },
  async exists(file) {
    try {
      await nodeFs.access(file);
      return true;
    } catch {
      return false;
    }
  },
};

export interface SnapshotStoreOptions {
  readonly fs?: SnapshotFs;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => Date;
  readonly warn?: (message: string) => void;
}

/** Safe folder name for a session id. */
export function sessionDirName(sessionId: string): string {
  if (/^[A-Za-z0-9._-]{1,100}$/.test(sessionId) && !/^\.+$/.test(sessionId)) return sessionId;
  return `id-${sha256(sessionId).slice(0, 32)}`;
}

export class SnapshotStore {
  private readonly fs: SnapshotFs;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => Date;
  private readonly warn: (message: string) => void;
  /** Loaded indexes by session dir. */
  private readonly indexes = new Map<string, Promise<SnapshotEntry[]>>();
  /** Serializes writes per session dir. */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** `root` = `<globalStorage>/snapshots`. */
  constructor(
    readonly root: string,
    o: SnapshotStoreOptions = {},
  ) {
    this.fs = o.fs ?? nodeSnapshotFs;
    this.platform = o.platform ?? process.platform;
    this.now = o.now ?? (() => new Date());
    this.warn = o.warn ?? (() => undefined);
  }

  /**
   * Records the pre-edit content of `file` (absolute) for `sessionId`, unless
   * the session already has a baseline for it. True when this call recorded it.
   */
  recordBaseline(
    sessionId: string,
    file: string,
    before: BaselineInput,
    source: BaselineSource = 'edit',
  ): Promise<boolean> {
    const dir = sessionDirName(sessionId);
    return this.serial(dir, async () => {
      const entries = await this.load(dir);
      const key = pathKey(file, this.platform);
      if (entries.some((e) => pathKey(e.path, this.platform) === key)) return false;
      let baseline: string = NEW_FILE;
      if (before !== NEW_FILE) {
        baseline = sha256(before.text);
        const blob = this.blobPath(dir, baseline);
        if (!(await this.fs.exists(blob))) await this.fs.writeText(blob, before.text);
      }
      const next = [...entries, { path: file, baseline, source, at: this.now().toISOString() }];
      await this.fs.writeText(this.indexPath(dir), JSON.stringify({ version: SNAPSHOT_FORMAT_VERSION, files: next }));
      this.indexes.set(dir, Promise.resolve(next));
      return true;
    });
  }

  /** The baseline of `file` in `sessionId`; undefined when there is none (or its blob is gone). */
  async baseline(sessionId: string, file: string): Promise<Baseline | undefined> {
    const dir = sessionDirName(sessionId);
    const key = pathKey(file, this.platform);
    const entry = (await this.load(dir)).find((e) => pathKey(e.path, this.platform) === key);
    if (!entry) return undefined;
    // Older or unknown sources read as `edit`.
    const source: BaselineSource = entry.source === 'git' ? 'git' : 'edit';
    if (entry.baseline === NEW_FILE) return { kind: 'new', source };
    if (!/^[0-9a-f]{64}$/.test(entry.baseline)) return undefined;
    const text = await this.fs.readText(this.blobPath(dir, entry.baseline));
    return text === undefined ? undefined : { kind: 'text', text, source };
  }

  /** The files with a baseline, in recording order. */
  async list(sessionId: string): Promise<readonly SnapshotEntry[]> {
    return this.load(sessionDirName(sessionId));
  }

  private load(dir: string): Promise<SnapshotEntry[]> {
    let p = this.indexes.get(dir);
    if (!p) {
      p = this.readIndex(dir);
      this.indexes.set(dir, p);
      // A failed read is retried next time.
      p.catch(() => this.indexes.delete(dir));
    }
    return p;
  }

  private async readIndex(dir: string): Promise<SnapshotEntry[]> {
    const file = this.indexPath(dir);
    const raw = await this.fs.readText(file);
    if (raw === undefined) return [];
    try {
      const data = JSON.parse(raw) as { files?: unknown };
      if (!Array.isArray(data.files)) throw new Error('no "files" array');
      return data.files.filter(isEntry);
    } catch (err) {
      this.warn(`Snapshot index ${file} is unreadable and is ignored: ${err instanceof Error ? err.message : err}`);
      return [];
    }
  }

  private serial<T>(dir: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(dir) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      dir,
      next.catch(() => undefined),
    );
    return next;
  }

  private indexPath(dir: string): string {
    return path.join(this.root, dir, 'index.json');
  }

  private blobPath(dir: string, hash: string): string {
    return path.join(this.root, dir, 'blobs', `${hash}.txt`);
  }
}

function isEntry(e: unknown): e is SnapshotEntry {
  const x = e as Partial<SnapshotEntry> | null;
  return (
    !!x &&
    typeof x.path === 'string' &&
    path.isAbsolute(x.path) &&
    typeof x.baseline === 'string' &&
    (typeof x.source === 'string' || x.source === undefined) &&
    (typeof x.at === 'string' || x.at === undefined)
  );
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}
