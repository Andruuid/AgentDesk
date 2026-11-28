// SQLite FTS5 store of the search index (S-31). No vscode import.
//
// Engine: Node's built-in `node:sqlite` (no native module, no WASM). Checked
// in S-31 step 1 against VS Code 1.148's runtime run as Node
// (ELECTRON_RUN_AS_NODE): Node 24.22.1 / Electron 43.8.10, SQLite 3.53.4,
// FTS5 compiled in. Probes in that runtime:
// - `require('node:sqlite')` loads inside a `worker_threads` worker too.
// - A file-backed DB in WAL mode written by the worker is read by a second
//   `readOnly` connection while the writer keeps writing (the reader sees
//   each commit; its writes fail with "attempt to write a readonly
//   database"). A read-only open of a WAL DB whose writer has closed works
//   too (SQLite recreates -wal/-shm). This is the two-window case.
// ASSUMPTION: the minimum engine (^1.146) ships the same Node major (24),
// so `node:sqlite` with FTS5 is there as well; not checked on 1.146 itself.
//
// File: `<globalStorage>/index/search-v1.sqlite`.
// Schema v1 (`PRAGMA user_version = 1`) -- the index "migration" of S-31:
// - `docs`: one row per indexed session file: `key` = pathKey(file), the
//   real path, session id, title, updated, archived, and the file's mtime and
//   size when it was indexed (changed files are re-read, S-32 adds a manifest).
// - `turns_fts`: FTS5 over `text` (+ `kind` UNINDEXED), tokenizer unicode61
//   with diacritics removed, prefix indexes for 2 and 3 characters. One row
//   per transcript turn plus one title/summary row. Its rowid encodes the
//   document and turn: `docId * ROWS_PER_DOC + (turn + 1)`, so replacing a
//   document deletes one rowid range instead of scanning the table.
// Migration rules: the writer creates v1 on an empty file; a file with any
// other user_version, or one SQLite cannot read, is deleted and rebuilt
// (it is only a cache of the vault). Readers never migrate: a missing or
// non-v1 file reads as "not ready" until the writer has built it. A later
// schema (S-32: v2) bumps user_version and rebuilds the same way.
//
// Matching: every query token must match (implicit AND); the last token is a
// prefix query (`"roundin"*` finds "rounding"), which is what typing needs
// and what the prefix index makes cheap. Ranking: per session the best
// (lowest) bm25 of its rows, ties broken by `updated`, newest first.

import { promises as fs, mkdirSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathKey } from '../vault/sessionRepo';
import type { RowKind, SessionDoc } from './indexDocuments';

export const SCHEMA_VERSION = 1;
export const INDEX_FILE_NAME = 'search-v1.sqlite';
/** Room for this many rows (turns + title) per document in the rowid space. */
export const ROWS_PER_DOC = 1_048_576;

export interface FileStamp {
  readonly mtime: number;
  readonly size: number;
}

export interface SearchHit {
  readonly file: string;
  readonly sessionId: string;
  readonly title: string;
  readonly updated: string;
  readonly archived: boolean;
  /** Best-matching turn of the session (`-1` = title/summary). */
  readonly turn: number;
  readonly kind: RowKind;
  /** A short excerpt around the match, single line. */
  readonly snippet: string;
  /** bm25 score; lower is better. */
  readonly score: number;
}

export class IndexNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexNotReadyError';
  }
}

const SCHEMA = `
CREATE TABLE docs (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  file TEXT NOT NULL,
  session_id TEXT NOT NULL,
  title TEXT NOT NULL,
  updated TEXT NOT NULL,
  archived INTEGER NOT NULL,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL
);
CREATE VIRTUAL TABLE turns_fts USING fts5(
  text,
  kind UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
PRAGMA user_version = ${SCHEMA_VERSION};
`;

/** FTS5 query for the user's text: tokens quoted, AND-ed, the last one as a prefix. Undefined when empty. */
export function ftsQuery(input: string): string | undefined {
  const tokens = input.match(/[\p{L}\p{N}]+/gu);
  if (!tokens?.length) return undefined;
  return tokens.map((t, i) => `"${t}"${i === tokens.length - 1 ? '*' : ''}`).join(' ');
}

export class FtsStore {
  private readonly stmts = new Map<string, StatementSync>();

  /** Use `FtsStore.open`. */
  constructor(
    private readonly db: DatabaseSync,
    readonly readOnly: boolean,
  ) {}

  /**
   * Opens (writer: creates or rebuilds) the index. A reader throws
   * IndexNotReadyError while the file is missing or not schema v1.
   */
  static open(file: string, options: { readOnly: boolean }): FtsStore {
    return options.readOnly ? openReader(file) : openWriter(file);
  }

  close(): void {
    this.stmts.clear();
    if (this.db.isOpen) this.db.close();
  }

  /** mtime/size of every indexed file, by pathKey. */
  stamps(): Map<string, FileStamp> {
    const out = new Map<string, FileStamp>();
    for (const r of this.stmt('SELECT key, mtime, size FROM docs').all()) {
      out.set(String(r.key), { mtime: Number(r.mtime), size: Number(r.size) });
    }
    return out;
  }

  /** Replaces the document of `doc.file` (one transaction). */
  upsert(doc: SessionDoc, stamp: FileStamp): void {
    this.assertWritable();
    const key = pathKey(doc.file);
    this.transaction(() => {
      const existing = this.stmt('SELECT id FROM docs WHERE key = ?').get(key);
      let id: number;
      if (existing) {
        id = Number(existing.id);
        this.deleteRows(id);
        this.stmt(
          'UPDATE docs SET file = ?, session_id = ?, title = ?, updated = ?, archived = ?, mtime = ?, size = ? WHERE id = ?',
        ).run(doc.file, doc.sessionId, doc.title, doc.updated, doc.archived ? 1 : 0, stamp.mtime, stamp.size, id);
      } else {
        const row = this.stmt(
          'INSERT INTO docs (key, file, session_id, title, updated, archived, mtime, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
        ).get(key, doc.file, doc.sessionId, doc.title, doc.updated, doc.archived ? 1 : 0, stamp.mtime, stamp.size);
        id = Number(row?.id);
      }
      const insert = this.stmt('INSERT INTO turns_fts (rowid, text, kind) VALUES (?, ?, ?)');
      for (const r of doc.rows) {
        const slot = r.turn + 1;
        if (slot < 0 || slot >= ROWS_PER_DOC) continue;
        insert.run(id * ROWS_PER_DOC + slot, r.text, r.kind);
      }
    });
  }

  /** Removes the document of a file (by path or pathKey). */
  remove(fileOrKey: string): void {
    this.assertWritable();
    const key = pathKey(fileOrKey);
    this.transaction(() => {
      const existing = this.stmt('SELECT id FROM docs WHERE key = ?').get(key);
      if (!existing) return;
      this.deleteRows(Number(existing.id));
      this.stmt('DELETE FROM docs WHERE id = ?').run(Number(existing.id));
    });
  }

  /** Number of indexed documents. */
  count(): number {
    return Number(this.stmt('SELECT count(*) AS n FROM docs').get()?.n ?? 0);
  }

  /** Sessions matching `input` (see ftsQuery), best first. */
  search(input: string, limit = 50): SearchHit[] {
    const match = ftsQuery(input);
    if (!match) return [];
    // MATERIALIZED: bm25() only works in the FTS query itself; a flattened
    // CTE would move it into the GROUP BY ("unable to use function bm25").
    // Bare `rid` next to MIN() takes the best row's value (SQLite rule).
    const rows = this.stmt(
      `WITH hits AS MATERIALIZED (
         SELECT rowid AS rid, bm25(turns_fts) AS score FROM turns_fts WHERE turns_fts MATCH ?
       ),
       best AS (
         SELECT rid / ${ROWS_PER_DOC} AS doc, rid, MIN(score) AS score FROM hits GROUP BY rid / ${ROWS_PER_DOC}
       )
       SELECT d.file, d.session_id, d.title, d.updated, d.archived, b.rid, b.score
       FROM best b JOIN docs d ON d.id = b.doc
       ORDER BY round(b.score, 6), d.updated DESC
       LIMIT ?`,
    ).all(match, limit);
    const snippet = this.stmt(
      `SELECT kind, snippet(turns_fts, 0, '', '', '…', 12) AS snip FROM turns_fts WHERE turns_fts MATCH ? AND rowid = ?`,
    );
    return rows.map((r) => {
      const rid = Number(r.rid);
      const s = snippet.get(match, rid);
      return {
        file: String(r.file),
        sessionId: String(r.session_id),
        title: String(r.title),
        updated: String(r.updated),
        archived: Number(r.archived) === 1,
        turn: (rid % ROWS_PER_DOC) - 1,
        kind: String(s?.kind ?? 'title') as RowKind,
        snippet: String(s?.snip ?? '')
          .replace(/\s+/g, ' ')
          .trim(),
        score: Number(r.score),
      };
    });
  }

  private deleteRows(id: number): void {
    this.stmt('DELETE FROM turns_fts WHERE rowid >= ? AND rowid < ?').run(id * ROWS_PER_DOC, (id + 1) * ROWS_PER_DOC);
  }

  private transaction(fn: () => void): void {
    this.db.exec('BEGIN');
    try {
      fn();
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private assertWritable(): void {
    if (this.readOnly) throw new Error('The search index is open read-only (another window writes it).');
  }

  private stmt(sql: string): StatementSync {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }
}

function openWriter(file: string): FtsStore {
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    return initWriter(file);
  } catch {
    // Unreadable or unknown schema: it is only a cache, rebuild it.
    removeDatabaseFiles(file);
    return initWriter(file);
  }
}

function initWriter(file: string): FtsStore {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version === 0) {
      const tables = Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get()?.n ?? 0);
      if (tables > 0) throw new Error('Index file has tables but no schema version.');
      db.exec(`BEGIN; ${SCHEMA} COMMIT;`);
    } else if (version !== SCHEMA_VERSION) {
      throw new Error(`Index schema v${version} is not v${SCHEMA_VERSION}.`);
    }
    return new FtsStore(db, false);
  } catch (err) {
    db.close();
    throw err;
  }
}

function openReader(file: string): FtsStore {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch (err) {
    throw new IndexNotReadyError(`The search index is not built yet (${(err as Error).message}).`);
  }
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version !== SCHEMA_VERSION) throw new IndexNotReadyError(`The search index is at schema v${version}.`);
    return new FtsStore(db, true);
  } catch (err) {
    db.close();
    throw err instanceof IndexNotReadyError ? err : new IndexNotReadyError((err as Error).message);
  }
}

function removeDatabaseFiles(file: string): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(file + suffix, { force: true });
}

/** Stat of a file as the index stores it; undefined when it is gone. */
export async function stampOf(file: string): Promise<FileStamp | undefined> {
  try {
    const s = await fs.stat(file);
    return { mtime: s.mtimeMs, size: s.size };
  } catch {
    return undefined;
  }
}
