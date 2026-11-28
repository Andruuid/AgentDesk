// SQLite FTS5 store of the search index (S-31, schema v2 in S-32, v3 in S-33). No vscode import.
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
// File: `<globalStorage>/index/search-v1.sqlite` (the name is kept from v1;
// the schema version is `PRAGMA user_version`).
//
// Schema v3 (S-33: v2 of S-32 plus `pdf_text`; v1 was S-31's `docs` + `turns_fts`):
// - `manifest`: one row per indexed vault file (the index manifest, see
//   indexManifest.ts): `key` = pathKey(file), real path, kind (`session` |
//   `item` | `context` | `project`), archived (from the location, S-15), and
//   the mtime/size the file had when it was read. Its `id` is the document id.
// - `sessions` (session id, item id, title, updated, provider), `items`
//   (item id, project slug, key, title, phase, labels as JSON, branch,
//   updated), `context_files` (item id, name inside `context/`, text kind:
//   `text` | `none` | `pdf` (S-33); updated) and `projects` (slug, name):
//   per-kind metadata keyed by `doc` = manifest id.
// - `content_fts`: FTS5 over `text` (+ `kind` UNINDEXED), tokenizer unicode61
//   with diacritics removed, prefix indexes for 2 and 3 characters. Rows:
//   see indexDocuments.ts. Its rowid encodes document and row:
//   `docId * ROWS_PER_DOC + (turn + 1)`, so replacing a document deletes one
//   rowid range instead of scanning the table.
// - `meta`: `complete` = '1' once a full pass over the vault has finished
//   (readers report results as partial before that).
// - `pdf_text` (v3, S-33): the PDF extraction cache, keyed by pathKey + the
//   mtime/size the PDF had when it was read; holds the extracted text (or ''
//   for "no text") and the status (`text` | `partial` | `none`, pdfText.ts).
//   A PDF whose stamp is unchanged is never parsed again (AC4), also not by
//   Rebuild Search Index: `reset()` keeps this table (its rows are only valid
//   for their exact stamp anyway). Rows follow renames and are dropped with
//   their document.
//
// Migration rules: the writer creates v3 on an empty file. A file at any
// other user_version (v1, v2, or a newer schema written by a newer AgentDesk)
// is reset in place -- every table dropped, v3 created -- and rebuilt in the
// background by the next full pass; a file SQLite cannot read (corrupt) is
// deleted and recreated. In place first because on Windows a file another
// window's reader has open cannot be deleted. It is only a cache of the
// vault. Readers never migrate: a missing or older/newer file reads as "not
// ready" until the writer has built it. v2 -> v3 is a reset rather than an
// additive CREATE TABLE because v2 indexed PDFs by name only and its manifest
// says they are unchanged: only a rebuild re-reads them.
//
// S-34 filters (queryParser.ts) are applied in SQL (`filterClause`): a
// session or context file takes project, key, labels and phase from its item
// (joined by `item_id`; index `items_item_id`, created with IF NOT EXISTS on
// every writer open, so a v3 file from S-33 gets it too and stays v3).
//
// Matching: every query token must match (implicit AND); the last token is a
// prefix query (`"roundin"*` finds "rounding"), which is what typing needs
// and what the prefix index makes cheap. Per document the best (lowest)
// bm25 of its rows counts; searchQuery.ts merges kinds, name hits and recency.

import { promises as fs, mkdirSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathKey } from '../vault/sessionRepo';
import type { DocKind, IndexDoc, RowKind } from './indexDocuments';
import type { FileStamp, ManifestEntry } from './indexManifest';
import type { PdfTextStatus } from './pdfText';
import { nextDay, type SearchFilters } from './queryParser';

export type { FileStamp } from './indexManifest';

export const SCHEMA_VERSION = 3;
export const INDEX_FILE_NAME = 'search-v1.sqlite';
/** Tables `reset()` keeps (the PDF extraction cache). */
const KEPT_ON_RESET = ['pdf_text'];

/** A cached PDF extraction (see pdfText.ts). */
export interface CachedPdfText {
  readonly status: PdfTextStatus;
  readonly text: string;
  readonly pages: number;
}

/** Room for this many rows (turns + title) per document in the rowid space. */
export const ROWS_PER_DOC = 1_048_576;

/** A full-text match: the best row of one document. */
export interface FtsHit {
  readonly doc: number;
  readonly kind: DocKind;
  /** Best-matching row (`-1` = title). */
  readonly turn: number;
  readonly rowKind: RowKind;
  /** A short excerpt around the match, single line. */
  readonly snippet: string;
  /** bm25 score; lower is better. */
  readonly score: number;
}

/** What a result shows about a document. */
export interface DocInfo {
  readonly doc: number;
  readonly kind: DocKind;
  readonly file: string;
  readonly archived: boolean;
  readonly title: string;
  readonly updated: string;
  readonly sessionId?: string;
  readonly itemId?: string;
  readonly projectSlug?: string;
  readonly key?: string;
  readonly labels?: readonly string[];
  /** Context files: path inside `context/`. */
  readonly name?: string;
}

/** Input of the in-memory name index (nameIndex.ts). */
export interface NameDoc {
  readonly id: number;
  readonly kind: 'session' | 'item';
  readonly title: string;
  readonly key: string;
  readonly labels: string;
}

export class IndexNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IndexNotReadyError';
  }
}

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE manifest (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  file TEXT NOT NULL,
  kind TEXT NOT NULL,
  archived INTEGER NOT NULL,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL
);
CREATE TABLE sessions (
  doc INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  item_id TEXT,
  title TEXT NOT NULL,
  updated TEXT NOT NULL,
  provider TEXT
);
CREATE TABLE items (
  doc INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  project TEXT NOT NULL,
  key TEXT,
  title TEXT NOT NULL,
  phase TEXT,
  labels TEXT NOT NULL,
  branch TEXT,
  updated TEXT NOT NULL
);
CREATE TABLE context_files (
  doc INTEGER PRIMARY KEY,
  item_id TEXT NOT NULL,
  name TEXT NOT NULL,
  text_kind TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE TABLE projects (doc INTEGER PRIMARY KEY, slug TEXT NOT NULL, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pdf_text (
  key TEXT PRIMARY KEY,
  mtime REAL NOT NULL,
  size INTEGER NOT NULL,
  status TEXT NOT NULL,
  pages INTEGER NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS items_item_id ON items (item_id);
CREATE VIRTUAL TABLE content_fts USING fts5(
  text,
  kind UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
PRAGMA user_version = ${SCHEMA_VERSION};
`;

const KIND_TABLE: Record<DocKind, string> = {
  session: 'sessions',
  item: 'items',
  context: 'context_files',
  project: 'projects',
};

/** FTS5 query for the user's text: tokens quoted, AND-ed, the last one as a prefix. Undefined when empty. */
export function ftsQuery(input: string): string | undefined {
  const tokens = input.match(/[\p{L}\p{N}]+/gu);
  if (!tokens?.length) return undefined;
  return tokens.map((t, i) => `"${t}"${i === tokens.length - 1 ? '*' : ''}`).join(' ');
}

export class FtsStore {
  private readonly stmts = new Map<string, StatementSync>();
  private writes = 0;

  /** Use `FtsStore.open`. */
  constructor(
    private readonly db: DatabaseSync,
    readonly readOnly: boolean,
    /** Writer: the file was created or reset on open (it needs a full build). */
    readonly fresh = false,
  ) {}

  /**
   * Opens (writer: creates, migrates or rebuilds) the index. A reader throws
   * IndexNotReadyError while the file is missing or not at SCHEMA_VERSION.
   */
  static open(file: string, options: { readOnly: boolean }): FtsStore {
    return options.readOnly ? openReader(file) : openWriter(file);
  }

  close(): void {
    this.stmts.clear();
    if (this.db.isOpen) this.db.close();
  }

  /**
   * Changes whenever the content may have changed: commits of other
   * connections (`PRAGMA data_version`) and this connection's own writes.
   */
  version(): string {
    const dv = Number(this.db.prepare('PRAGMA data_version').get()?.data_version ?? 0);
    return `${dv}:${this.writes}`;
  }

  /** Reader: false once the writer migrated the file to another schema. */
  schemaIsCurrent(): boolean {
    return Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0) === SCHEMA_VERSION;
  }

  /** True once a full pass over the vault finished. */
  isComplete(): boolean {
    return this.stmt("SELECT value FROM meta WHERE key = 'complete'").get()?.value === '1';
  }

  setComplete(complete: boolean): void {
    this.assertWritable();
    this.stmt(
      "INSERT INTO meta (key, value) VALUES ('complete', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(complete ? '1' : '0');
  }

  /** Drops everything but the PDF cache and recreates the schema in place (Rebuild Search Index). */
  reset(): void {
    this.assertWritable();
    this.stmts.clear();
    resetSchema(this.db, KEPT_ON_RESET);
    this.writes++;
  }

  /** The manifest rows (see indexManifest.ts). */
  manifest(): ManifestEntry[] {
    return this.stmt('SELECT key, file, kind, archived, mtime, size FROM manifest')
      .all()
      .map((r) => ({
        key: String(r.key),
        file: String(r.file),
        kind: String(r.kind) as DocKind,
        archived: Number(r.archived) === 1,
        mtime: Number(r.mtime),
        size: Number(r.size),
      }));
  }

  /** Replaces the document of `doc.file` (one transaction). */
  upsert(doc: IndexDoc, stamp: FileStamp): void {
    this.assertWritable();
    const key = pathKey(doc.file);
    this.transaction(() => {
      const existing = this.stmt('SELECT id, kind FROM manifest WHERE key = ?').get(key);
      let id: number;
      if (existing) {
        id = Number(existing.id);
        this.deleteRows(id, String(existing.kind) as DocKind);
        this.stmt('UPDATE manifest SET file = ?, kind = ?, archived = ?, mtime = ?, size = ? WHERE id = ?').run(
          doc.file,
          doc.kind,
          doc.archived ? 1 : 0,
          stamp.mtime,
          stamp.size,
          id,
        );
      } else {
        const row = this.stmt(
          'INSERT INTO manifest (key, file, kind, archived, mtime, size) VALUES (?, ?, ?, ?, ?, ?) RETURNING id',
        ).get(key, doc.file, doc.kind, doc.archived ? 1 : 0, stamp.mtime, stamp.size);
        id = Number(row?.id);
      }
      this.insertMeta(id, doc);
      const insert = this.stmt('INSERT INTO content_fts (rowid, text, kind) VALUES (?, ?, ?)');
      for (const r of doc.rows) {
        const slot = r.turn + 1;
        if (slot < 0 || slot >= ROWS_PER_DOC) continue;
        insert.run(id * ROWS_PER_DOC + slot, r.text, r.kind);
      }
    });
    this.writes++;
  }

  /** A moved file: new path and archived flag, same rows (no re-read). */
  rename(fromKey: string, toFile: string, archived: boolean): void {
    this.assertWritable();
    const toKey = pathKey(toFile);
    this.transaction(() => {
      if (toKey !== fromKey) this.removeInTx(toKey);
      this.stmt('UPDATE manifest SET key = ?, file = ?, archived = ? WHERE key = ?').run(
        toKey,
        toFile,
        archived ? 1 : 0,
        fromKey,
      );
      if (toKey !== fromKey) this.stmt('UPDATE pdf_text SET key = ? WHERE key = ?').run(toKey, fromKey);
    });
    this.writes++;
  }

  /** Removes the document of a file (by path or pathKey). */
  remove(fileOrKey: string): void {
    this.assertWritable();
    const key = pathKey(fileOrKey);
    this.transaction(() => this.removeInTx(key));
    this.writes++;
  }

  /** The cached extraction of a PDF if its stamp is unchanged. */
  cachedPdfText(file: string, stamp: FileStamp): CachedPdfText | undefined {
    const r = this.stmt('SELECT status, pages, text FROM pdf_text WHERE key = ? AND mtime = ? AND size = ?').get(
      pathKey(file),
      stamp.mtime,
      stamp.size,
    );
    if (!r) return undefined;
    return { status: String(r.status) as PdfTextStatus, pages: Number(r.pages), text: String(r.text) };
  }

  /** Stores (replaces) the extraction of a PDF for its stamp. */
  putPdfText(file: string, stamp: FileStamp, result: CachedPdfText): void {
    this.assertWritable();
    this.stmt(
      `INSERT INTO pdf_text (key, mtime, size, status, pages, text) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET mtime = excluded.mtime, size = excluded.size, status = excluded.status,
         pages = excluded.pages, text = excluded.text`,
    ).run(pathKey(file), stamp.mtime, stamp.size, result.status, result.pages, result.text);
    this.writes++;
  }

  /** Drops cache rows of PDFs no longer indexed (after a full pass). */
  prunePdfCache(): void {
    this.assertWritable();
    this.stmt('DELETE FROM pdf_text WHERE key NOT IN (SELECT key FROM manifest)').run();
  }

  /** Number of PDF cache rows (tests, logs). */
  pdfCacheSize(): number {
    return Number(this.stmt('SELECT count(*) AS n FROM pdf_text').get()?.n ?? 0);
  }

  /** Number of indexed files (all kinds). */
  count(): number {
    return Number(this.stmt('SELECT count(*) AS n FROM manifest').get()?.n ?? 0);
  }

  /** Display name of a project by its `project.md` path; undefined when not indexed. */
  projectName(projectFile: string): string | undefined {
    const r = this.stmt('SELECT p.name FROM projects p JOIN manifest m ON m.id = p.doc WHERE m.key = ?').get(
      pathKey(projectFile),
    );
    return r ? String(r.name) : undefined;
  }

  /** Full-text matches, best first, at most `limitPerKind` documents per kind (S-34: matching `filters`). */
  searchFts(input: string, limitPerKind = 30, filters: SearchFilters = {}): FtsHit[] {
    const match = ftsQuery(input);
    if (!match) return [];
    const f = filterClause(filters);
    // MATERIALIZED: bm25() only works in the FTS query itself; a flattened
    // CTE would move it into the GROUP BY ("unable to use function bm25").
    // Bare `rid` next to MIN() takes the best row's value (SQLite rule).
    const rows = this.stmt(
      `WITH hits AS MATERIALIZED (
         SELECT rowid AS rid, bm25(content_fts) AS score FROM content_fts WHERE content_fts MATCH ?
       ),
       best AS (
         SELECT rid / ${ROWS_PER_DOC} AS doc, rid, MIN(score) AS score FROM hits GROUP BY rid / ${ROWS_PER_DOC}
       ),
       ranked AS (
         SELECT b.doc, b.rid, b.score, m.kind,
                ROW_NUMBER() OVER (PARTITION BY m.kind ORDER BY b.score) AS n
         FROM best b JOIN manifest m ON m.id = b.doc ${FILTER_JOINS}
         WHERE ${f.where}
       )
       SELECT doc, rid, score, kind FROM ranked WHERE n <= ? ORDER BY score`,
    ).all(match, ...f.params, limitPerKind);
    const snippet = this.stmt(
      `SELECT kind, snippet(content_fts, 0, '', '', '…', 12) AS snip FROM content_fts WHERE content_fts MATCH ? AND rowid = ?`,
    );
    return rows.map((r) => {
      const rid = Number(r.rid);
      const s = snippet.get(match, rid);
      return {
        doc: Number(r.doc),
        kind: String(r.kind) as DocKind,
        turn: (rid % ROWS_PER_DOC) - 1,
        rowKind: String(s?.kind ?? 'title') as RowKind,
        snippet: String(s?.snip ?? '')
          .replace(/\s+/g, ' ')
          .trim(),
        score: Number(r.score),
      };
    });
  }

  /**
   * Filters-only query (S-34, no text): documents matching `filters`, newest
   * first (live before archived), at most `limitPerKind` per kind. Score -1
   * for every hit (equal relevance; searchQuery.ts ranks by recency).
   */
  recentDocs(filters: SearchFilters, limitPerKind = 30): FtsHit[] {
    const f = filterClause(filters);
    return this.stmt(
      `WITH ranked AS (
         SELECT m.id AS doc, m.kind,
                ROW_NUMBER() OVER (PARTITION BY m.kind ORDER BY m.archived, ${UPDATED} DESC) AS n
         FROM manifest m ${FILTER_JOINS}
         WHERE m.kind <> 'project' AND ${f.where}
       )
       SELECT doc, kind FROM ranked WHERE n <= ?`,
    )
      .all(...f.params, limitPerKind)
      .map((r) => ({
        doc: Number(r.doc),
        kind: String(r.kind) as DocKind,
        turn: -1,
        rowKind: 'title' as const,
        snippet: '',
        score: -1,
      }));
  }

  /** The documents of `docs` that match `filters` (S-34: name-index hits are filtered here). */
  filterDocs(docs: readonly number[], filters: SearchFilters): Set<number> {
    if (!docs.length) return new Set();
    const f = filterClause(filters);
    const rows = this.stmt(
      `SELECT m.id FROM manifest m ${FILTER_JOINS}
       WHERE m.id IN (SELECT value FROM json_each(?)) AND ${f.where}`,
    ).all(JSON.stringify(docs), ...f.params);
    return new Set(rows.map((r) => Number(r.id)));
  }

  /** Display data of one document; undefined when gone. */
  docInfo(doc: number): DocInfo | undefined {
    const r = this.stmt(
      `SELECT m.id, m.kind, m.file, m.archived,
              s.session_id, s.item_id AS s_item, s.title AS s_title, s.updated AS s_updated,
              i.item_id AS i_item, i.project, i.key, i.title AS i_title, i.labels, i.updated AS i_updated,
              c.item_id AS c_item, c.name, c.updated AS c_updated
       FROM manifest m
       LEFT JOIN sessions s ON s.doc = m.id
       LEFT JOIN items i ON i.doc = m.id
       LEFT JOIN context_files c ON c.doc = m.id
       WHERE m.id = ?`,
    ).get(doc);
    if (!r) return undefined;
    const base = { doc, kind: String(r.kind) as DocKind, file: String(r.file), archived: Number(r.archived) === 1 };
    switch (base.kind) {
      case 'session':
        return {
          ...base,
          title: str(r.s_title) ?? path.basename(base.file),
          updated: str(r.s_updated) ?? '',
          sessionId: str(r.session_id),
          itemId: str(r.s_item),
        };
      case 'item':
        return {
          ...base,
          title: str(r.i_title) ?? '',
          updated: str(r.i_updated) ?? '',
          itemId: str(r.i_item),
          projectSlug: str(r.project),
          key: str(r.key),
          labels: parseLabels(r.labels),
        };
      case 'context':
        return {
          ...base,
          title: str(r.name) ?? path.basename(base.file),
          name: str(r.name),
          updated: str(r.c_updated) ?? '',
          itemId: str(r.c_item),
        };
      default:
        return { ...base, title: path.basename(base.file), updated: '' };
    }
  }

  /** Session and item names for the name index. */
  nameDocs(): NameDoc[] {
    const sessions = this.stmt('SELECT doc, title FROM sessions')
      .all()
      .map((r) => ({ id: Number(r.doc), kind: 'session' as const, title: String(r.title), key: '', labels: '' }));
    const items = this.stmt('SELECT doc, title, key, labels FROM items')
      .all()
      .map((r) => ({
        id: Number(r.doc),
        kind: 'item' as const,
        title: String(r.title),
        key: str(r.key) ?? '',
        labels: parseLabels(r.labels).join(' '),
      }));
    return [...items, ...sessions];
  }

  private insertMeta(id: number, doc: IndexDoc): void {
    switch (doc.kind) {
      case 'session':
        this.stmt(
          'INSERT INTO sessions (doc, session_id, item_id, title, updated, provider) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(id, doc.sessionId, doc.itemId ?? null, doc.title, doc.updated, doc.provider ?? null);
        return;
      case 'item':
        this.stmt(
          'INSERT INTO items (doc, item_id, project, key, title, phase, labels, branch, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
          id,
          doc.itemId,
          doc.projectSlug,
          doc.key ?? null,
          doc.title,
          doc.phase ?? null,
          JSON.stringify(doc.labels),
          doc.branch ?? null,
          doc.updated,
        );
        return;
      case 'context':
        this.stmt('INSERT INTO context_files (doc, item_id, name, text_kind, updated) VALUES (?, ?, ?, ?, ?)').run(
          id,
          doc.itemId,
          doc.name,
          doc.textKind,
          doc.updated,
        );
        return;
      case 'project':
        this.stmt('INSERT INTO projects (doc, slug, name) VALUES (?, ?, ?)').run(id, doc.slug, doc.name);
        return;
    }
  }

  private removeInTx(key: string): void {
    const existing = this.stmt('SELECT id, kind FROM manifest WHERE key = ?').get(key);
    if (!existing) return;
    const id = Number(existing.id);
    this.deleteRows(id, String(existing.kind) as DocKind);
    this.stmt('DELETE FROM manifest WHERE id = ?').run(id);
    this.stmt('DELETE FROM pdf_text WHERE key = ?').run(key);
  }

  private deleteRows(id: number, kind: DocKind): void {
    this.stmt('DELETE FROM content_fts WHERE rowid >= ? AND rowid < ?').run(id * ROWS_PER_DOC, (id + 1) * ROWS_PER_DOC);
    const table = KIND_TABLE[kind];
    if (table) this.stmt(`DELETE FROM ${table} WHERE doc = ?`).run(id);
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

/**
 * Joins for `filterClause`: `s`/`c` the session/context row of manifest `m`,
 * `i` its own item row (items), `pi` the item a session or context file
 * belongs to. At most one row each (`pi` by a LIMIT 1 subquery, so a
 * transient duplicate item id never duplicates a hit).
 */
const FILTER_JOINS = `
  LEFT JOIN sessions s ON s.doc = m.id
  LEFT JOIN context_files c ON c.doc = m.id
  LEFT JOIN items i ON i.doc = m.id
  LEFT JOIN items pi ON pi.doc = (
    SELECT x.doc FROM items x WHERE x.item_id = COALESCE(s.item_id, c.item_id) ORDER BY x.doc LIMIT 1
  )`;
const UPDATED = `COALESCE(s.updated, i.updated, c.updated, '')`;

/** SQL condition (over FILTER_JOINS) for the filters; same rules as filterMatch.ts. */
export function filterClause(f: SearchFilters): { where: string; params: (string | number)[] } {
  const where: string[] = ['1'];
  const params: (string | number)[] = [];
  const list = (n: number): string => Array.from({ length: n }, () => '?').join(', ');
  if (f.archivedOnly) where.push('m.archived = 1');
  if (f.projects?.length) {
    const ors = f.projects.map(() => {
      return `(lower(COALESCE(i.project, pi.project)) LIKE ? ESCAPE '!'
        OR lower(COALESCE(i.project, pi.project)) IN (SELECT lower(slug) FROM projects WHERE lower(name) LIKE ? ESCAPE '!'))`;
    });
    where.push(`(${ors.join(' OR ')})`);
    for (const p of f.projects) params.push(likePrefix(p), likePrefix(p));
  }
  for (const l of f.labels ?? []) {
    where.push(`EXISTS (SELECT 1 FROM json_each(COALESCE(i.labels, pi.labels, '[]')) WHERE lower(value) = ?)`);
    params.push(l);
  }
  if (f.phases?.length) {
    where.push(`(${f.phases.map(() => `instr(lower(COALESCE(i.phase, pi.phase, '')), ?) > 0`).join(' OR ')})`);
    params.push(...f.phases);
  }
  if (f.keys?.length) {
    where.push(`upper(COALESCE(i.key, pi.key, '')) IN (${list(f.keys.length)})`);
    params.push(...f.keys);
  }
  if (f.providers?.length) {
    where.push(`m.kind = 'session' AND lower(COALESCE(s.provider, '')) IN (${list(f.providers.length)})`);
    params.push(...f.providers);
  }
  if (f.before) {
    where.push(`${UPDATED} <> '' AND ${UPDATED} < ?`);
    params.push(f.before);
  }
  if (f.after) {
    where.push(`${UPDATED} >= ?`);
    params.push(nextDay(f.after));
  }
  return { where: where.join(' AND '), params };
}

function likePrefix(v: string): string {
  return `${v.replace(/[!%_]/g, (c) => `!${c}`)}%`;
}

function str(v: unknown): string | undefined {
  return v === null || v === undefined ? undefined : String(v);
}

function parseLabels(v: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(v ?? '[]'));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function openWriter(file: string): FtsStore {
  mkdirSync(path.dirname(file), { recursive: true });
  try {
    return initWriter(file);
  } catch {
    // Unreadable: it is only a cache, rebuild it.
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
    if (version === SCHEMA_VERSION) {
      // A quick structural check, so a damaged file is rebuilt now rather than failing later.
      db.prepare('SELECT count(*) FROM manifest').get();
      db.exec('CREATE INDEX IF NOT EXISTS items_item_id ON items (item_id)');
      return new FtsStore(db, false);
    }
    // Empty file, v1 (S-31), v2 (S-32) or a newer schema: (re)create the schema in place.
    resetSchema(db);
    return new FtsStore(db, false, true);
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Drops every table (but `keep`) and creates the schema, in one transaction. */
function resetSchema(db: DatabaseSync, keep: readonly string[] = []): void {
  db.exec('BEGIN');
  try {
    const objects = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((r) => ({ name: String(r.name), virtual: /^CREATE VIRTUAL/i.test(String(r.sql ?? '')) }))
      .filter((o) => !keep.includes(o.name));
    // Virtual tables first: dropping one drops its shadow tables.
    for (const o of objects.filter((x) => x.virtual)) db.exec(`DROP TABLE IF EXISTS "${o.name.replace(/"/g, '""')}"`);
    for (const o of objects.filter((x) => !x.virtual)) db.exec(`DROP TABLE IF EXISTS "${o.name.replace(/"/g, '""')}"`);
    db.exec(SCHEMA);
    db.exec('COMMIT');
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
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

/** Deletes the index file and its WAL/SHM side files (a corrupt index; throws when another process holds it open). */
export function removeDatabaseFiles(file: string): void {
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
