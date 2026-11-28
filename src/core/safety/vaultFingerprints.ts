// Fingerprints of the vault's context text files (S-24), for the leak
// detector (vaultLeakDetector.ts). No vscode import; the file system is
// injected for tests.
//
// - Which files: every file directly in the given `context/` folders — the
//   chat passes the session's own item first, then every other work item
//   (archived included), because a copy of any vault file is a leak. Only
//   text files: known text extensions (TEXT_EXTENSIONS), at most
//   MAX_FINGERPRINT_BYTES, and no NUL byte in the first 8 KB. PDFs and other
//   binaries are skipped. Atomic-write temp files are skipped.
// - Cache: per file by path key + mtime + size; an unchanged file is never
//   read again, a removed one drops out. The index (whole hashes and
//   window hashes) is rebuilt only when something changed. When the same
//   text is in several files, the earlier folder wins the name (the
//   session's own item).
// - Off the main thread: performance rule 4 asks for a worker; the index
//   worker arrives with S-31. Until then the work is chunked async: file
//   reads and stats are async (libuv pool, at most READ_CONCURRENCY at a
//   time) and the hashing yields to the event loop (`setImmediate`) after
//   every file, so the extension host stays responsive. `current()` is
//   async, so moving the hashing into S-31's worker changes no caller.
// - `refresh()` is single-flight: a call while one runs waits for it and
//   then runs once more (coalesced).

import { promises as nodeFs } from 'node:fs';
import * as path from 'node:path';
import { isAtomicTempFile } from '../vault/atomicWrite';
import { mapLimit, pathKey } from '../vault/sessionRepo';
import { type VaultFingerprintIndex, EMPTY_FINGERPRINTS, wholeHash, windowHashes } from './vaultLeakDetector';

/** Larger context files are not fingerprinted (2 MB). */
export const MAX_FINGERPRINT_BYTES = 2 * 1024 * 1024;
const READ_CONCURRENCY = 16;
const SNIFF_BYTES = 8 * 1024;

/** Extensions read as text (lower case, with the dot). */
export const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  (
    '.md .markdown .mdx .txt .text .rst .adoc .org .tex .csv .tsv .json .jsonc .yaml .yml .toml .ini .cfg .conf ' +
    '.xml .html .htm .css .scss .less .js .mjs .cjs .ts .tsx .jsx .py .rb .php .java .kt .cs .go .rs .c .h .cpp ' +
    '.hpp .swift .sql .sh .bash .ps1 .bat .cmd .log .eml .feature .gradle .properties .env .graphql .proto .vue'
  ).split(' '),
);

export function isTextFileName(name: string): boolean {
  return TEXT_EXTENSIONS.has(path.extname(name).toLowerCase());
}

export interface FingerprintFs {
  readdir(dir: string): Promise<string[]>;
  /** undefined when it is not a file. */
  stat(file: string): Promise<{ size: number; mtimeMs: number } | undefined>;
  readFile(file: string): Promise<Buffer>;
}

export const nodeFingerprintFs: FingerprintFs = {
  async readdir(dir) {
    try {
      return await nodeFs.readdir(dir);
    } catch {
      return [];
    }
  },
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

interface Entry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly name: string;
  readonly whole: string | undefined;
  readonly windows: readonly number[];
}

export interface VaultFingerprintsOptions {
  readonly fs?: FingerprintFs;
  readonly maxBytes?: number;
  /** Yields to the event loop; default `setImmediate`. */
  readonly yieldNow?: () => Promise<void>;
  readonly warn?: (message: string) => void;
}

export class VaultFingerprints {
  private readonly fs: FingerprintFs;
  private readonly maxBytes: number;
  private readonly yieldNow: () => Promise<void>;
  private readonly warn: (message: string) => void;
  private readonly cache = new Map<string, Entry>();
  private index: VaultFingerprintIndex = EMPTY_FINGERPRINTS;
  private running: Promise<VaultFingerprintIndex> | undefined;
  private queued: { dirs: readonly string[]; promise: Promise<VaultFingerprintIndex> } | undefined;

  constructor(o: VaultFingerprintsOptions = {}) {
    this.fs = o.fs ?? nodeFingerprintFs;
    this.maxBytes = o.maxBytes ?? MAX_FINGERPRINT_BYTES;
    this.yieldNow = o.yieldNow ?? (() => new Promise<void>((r) => setImmediate(r)));
    this.warn = o.warn ?? (() => undefined);
  }

  /** The index after the running refresh (if any) finished. */
  current(): Promise<VaultFingerprintIndex> {
    return this.queued?.promise ?? this.running ?? Promise.resolve(this.index);
  }

  /** The last built index, without waiting. */
  get latest(): VaultFingerprintIndex {
    return this.index;
  }

  /** Number of fingerprinted files. */
  get size(): number {
    return this.cache.size;
  }

  /** Re-reads changed files of `contextDirs` (priority order) and rebuilds the index. */
  refresh(contextDirs: readonly string[]): Promise<VaultFingerprintIndex> {
    if (!this.running) {
      this.running = this.run(contextDirs).finally(() => {
        this.running = undefined;
      });
      return this.running;
    }
    if (this.queued) {
      this.queued.dirs = contextDirs;
      return this.queued.promise;
    }
    const queued: { dirs: readonly string[]; promise: Promise<VaultFingerprintIndex> } = {
      dirs: contextDirs,
      promise: undefined as unknown as Promise<VaultFingerprintIndex>,
    };
    queued.promise = this.running
      .catch(() => undefined)
      .then(() => {
        this.queued = undefined;
        return this.refresh(queued.dirs);
      });
    this.queued = queued;
    return queued.promise;
  }

  private async run(dirs: readonly string[]): Promise<VaultFingerprintIndex> {
    const seenDirs = new Set<string>();
    const uniqueDirs = dirs.filter((d) => {
      const key = pathKey(d);
      if (seenDirs.has(key)) return false;
      seenDirs.add(key);
      return true;
    });
    const files: string[] = [];
    const listings = await mapLimit(uniqueDirs, READ_CONCURRENCY, (d) => this.fs.readdir(d));
    uniqueDirs.forEach((d, i) => {
      for (const name of listings[i]!.sort()) {
        if (isTextFileName(name) && !isAtomicTempFile(name)) files.push(path.join(d, name));
      }
    });
    let changed = false;
    const live = new Set<string>();
    const stats = await mapLimit(files, READ_CONCURRENCY, (f) => this.fs.stat(f));
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const st = stats[i];
      const key = pathKey(file);
      if (!st || st.size > this.maxBytes) continue;
      live.add(key);
      const old = this.cache.get(key);
      if (old && old.mtimeMs === st.mtimeMs && old.size === st.size) continue;
      changed = true;
      try {
        const buf = await this.fs.readFile(file);
        const text = buf.subarray(0, SNIFF_BYTES).includes(0) ? undefined : buf.toString('utf8');
        this.cache.set(key, {
          mtimeMs: st.mtimeMs,
          size: st.size,
          name: path.basename(file),
          whole: text === undefined ? undefined : wholeHash(text),
          windows: text === undefined ? [] : windowHashes(text).filter((h): h is number => h !== undefined),
        });
      } catch (err) {
        live.delete(key);
        this.warn(`Vault fingerprint of ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await this.yieldNow();
    }
    for (const key of [...this.cache.keys()]) {
      if (!live.has(key)) {
        this.cache.delete(key);
        changed = true;
      }
    }
    if (changed || this.index === EMPTY_FINGERPRINTS) this.index = this.build(files.map((f) => pathKey(f)));
    return this.index;
  }

  /** Whole and window maps; the first file (priority order) wins a shared hash. */
  private build(order: readonly string[]): VaultFingerprintIndex {
    const whole = new Map<string, string>();
    const windows = new Map<number, string>();
    for (const key of order) {
      const e = this.cache.get(key);
      if (!e) continue;
      if (e.whole && !whole.has(e.whole)) whole.set(e.whole, e.name);
      for (const h of e.windows) if (!windows.has(h)) windows.set(h, e.name);
    }
    return { whole, windows };
  }
}
