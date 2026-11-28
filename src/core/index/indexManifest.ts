// Index manifest (S-32): what the index holds per vault file -- path,
// kind, archived flag and the mtime/size the file had when it was read.
// No vscode import, no I/O (the rows live in the `manifest` table of the
// index DB, see ftsStore.ts; the worker keeps this in-memory copy).
//
// It makes updates proportional to the change (performance rule 6):
// - A full pass over an unchanged vault only stats files: every file whose
//   stamp matches its manifest row is skipped (AC1).
// - A file that vanished from one place and appeared at its archive
//   counterpart (`projects/…` <-> `archive/projects/…`, S-15) with the same
//   stamp is a move: its rows are renamed (path + archived flag), not
//   re-read (AC2). `planScan` decides this; the updater applies it.

import * as path from 'node:path';
import { pathKey } from '../vault/sessionRepo';
import type { DocKind } from './indexDocuments';

export interface FileStamp {
  readonly mtime: number;
  readonly size: number;
}

export interface ManifestEntry extends FileStamp {
  /** pathKey(file). */
  readonly key: string;
  readonly file: string;
  readonly kind: DocKind;
  readonly archived: boolean;
}

/** A file found on disk by a scan. */
export interface ScannedFile {
  readonly file: string;
  readonly kind: DocKind;
  readonly archived: boolean;
  readonly stamp: FileStamp;
}

export interface ScanPlan {
  /** New or changed files: read them. */
  readonly read: ScannedFile[];
  /** Moved files: rename the manifest row `from` to `to`, keep the rows. */
  readonly moves: { readonly from: ManifestEntry; readonly to: ScannedFile }[];
  /** Vanished files that did not move: drop them. */
  readonly removed: ManifestEntry[];
  /** Files whose stamp matched (not read). */
  readonly unchanged: number;
}

export function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtime === b.mtime && a.size === b.size;
}

export class IndexManifest {
  private readonly byKey = new Map<string, ManifestEntry>();

  constructor(entries: Iterable<ManifestEntry> = []) {
    for (const e of entries) this.byKey.set(e.key, e);
  }

  get size(): number {
    return this.byKey.size;
  }

  get(fileOrKey: string): ManifestEntry | undefined {
    return this.byKey.get(pathKey(fileOrKey));
  }

  set(entry: ManifestEntry): void {
    this.byKey.set(entry.key, entry);
  }

  delete(fileOrKey: string): void {
    this.byKey.delete(pathKey(fileOrKey));
  }

  clear(): void {
    this.byKey.clear();
  }

  entries(): IterableIterator<ManifestEntry> {
    return this.byKey.values();
  }

  /** Entries for `p` itself and everything below it (a deleted file or folder). */
  under(p: string): ManifestEntry[] {
    const k = pathKey(p);
    const prefix = k + path.sep;
    const out: ManifestEntry[] = [];
    for (const e of this.byKey.values()) if (e.key === k || e.key.startsWith(prefix)) out.push(e);
    return out;
  }
}

/**
 * Compares scanned files with the manifest.
 * - `full`: the scan covered the whole vault, so every manifest entry not
 *   scanned has vanished.
 * - otherwise only `vanished` (entries known to be gone from disk) count.
 * `counterpart(file)` names where a file would have come from by a move
 * (its archive/live mirror), or undefined.
 */
export function planScan(
  manifest: IndexManifest,
  scanned: readonly ScannedFile[],
  options: {
    readonly full: boolean;
    readonly vanished?: Iterable<ManifestEntry>;
    readonly counterpart: (file: string) => string | undefined;
  },
): ScanPlan {
  const seen = new Set<string>();
  const unique: ScannedFile[] = [];
  for (const f of scanned) {
    const k = pathKey(f.file);
    if (seen.has(k)) continue;
    seen.add(k);
    unique.push(f);
  }
  const gone = new Map<string, ManifestEntry>();
  if (options.full) {
    for (const e of manifest.entries()) if (!seen.has(e.key)) gone.set(e.key, e);
  }
  for (const e of options.vanished ?? []) if (!seen.has(e.key)) gone.set(e.key, e);

  const read: ScannedFile[] = [];
  const moves: { from: ManifestEntry; to: ScannedFile }[] = [];
  let unchanged = 0;
  for (const f of unique) {
    const own = manifest.get(f.file);
    if (own) {
      if (own.kind === f.kind && sameStamp(own, f.stamp) && own.archived === f.archived) unchanged++;
      else read.push(f);
      continue;
    }
    const from = options.counterpart(f.file);
    const old = from === undefined ? undefined : gone.get(pathKey(from));
    if (old && old.kind === f.kind && sameStamp(old, f.stamp)) {
      moves.push({ from: old, to: f });
      gone.delete(old.key);
    } else {
      read.push(f);
    }
  }
  return { read, moves, removed: [...gone.values()], unchanged };
}
