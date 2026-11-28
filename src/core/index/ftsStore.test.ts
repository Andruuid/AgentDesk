import { promises as fs, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { FtsStore, ftsQuery, IndexNotReadyError, INDEX_FILE_NAME, SCHEMA_VERSION } from './ftsStore';
import { searchAll } from './searchQuery';
import { newSessionMeta, serializeSessionFile, type Turn } from '../session/sessionFile';
import { sessionDocument } from './indexDocuments';

let dir: string;
let dbFile: string;
const open: FtsStore[] = [];
function sessionText(opts: { id: string; title: string; updated: string; turns: Turn[] }): string {
  const meta = newSessionMeta({ id: opts.id, provider: 'lm', title: opts.title });
  meta.updated = opts.updated;
  return serializeSessionFile({ meta, turns: opts.turns });
}

const openStore = (readOnly = false): FtsStore => {
  const s = FtsStore.open(dbFile, { readOnly });
  open.push(s);
  return s;
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-fts-'));
  dbFile = path.join(dir, 'index', INDEX_FILE_NAME);
});
afterEach(async () => {
  for (const s of open.splice(0)) s.close();
  await fs.rm(dir, { recursive: true, force: true });
});

const search = (store: FtsStore, q: string) =>
  searchAll(store, undefined, q, { now: Date.parse('2026-11-28T00:00:00Z') });

function add(store: FtsStore, id: string, title: string, updated: string, turns: Turn[]): string {
  const file = path.join(dir, 'vault', `${id}.md`);
  const doc = sessionDocument(
    { file, id, title, updated, archived: false },
    sessionText({ id, title, updated, turns }),
  );
  store.upsert(doc, { mtime: 1, size: 1 });
  return file;
}

describe('ftsQuery', () => {
  it('quotes tokens and makes the last one a prefix', () => {
    expect(ftsQuery('banker roundin')).toBe('"banker" "roundin"*');
    expect(ftsQuery('  "a" OR b-c ')).toBe('"a" "OR" "b" "c"*');
    expect(ftsQuery(' -- ')).toBeUndefined();
  });
});

describe('FtsStore', () => {
  it('finds a word by its prefix (AC1)', () => {
    const store = openStore();
    const file = add(store, 's1', 'Totals', '2026-11-01T00:00:00Z', [
      { kind: 'assistant', text: 'The rounding is off by a cent.' },
    ]);
    add(store, 's2', 'Other', '2026-11-01T00:00:00Z', [{ kind: 'assistant', text: 'Nothing related.' }]);
    const hits = search(store, 'roundin');
    expect(hits.map((h) => h.file)).toEqual([file]);
    expect(hits[0]).toMatchObject({ sessionId: 's1', turn: 0, kind: 'assistant' });
    expect(hits[0]?.snippet).toContain('rounding');
  });

  it('finds a word that only occurs in tool output (AC3)', () => {
    const store = openStore();
    const file = add(store, 's1', 'Search', '2026-11-01T00:00:00Z', [
      { kind: 'user', text: 'look for it' },
      {
        kind: 'tool',
        callId: 'c',
        tool: 'grep',
        toolKind: 'search',
        title: 'grep',
        ok: true,
        output: 'src/money.ts: halfEvenRounder()',
      },
    ]);
    const hits = search(store, 'halfevenrounder');
    expect(hits.map((h) => [h.file, h.turn, h.kind])).toEqual([[file, 1, 'tool']]);
  });

  it('breaks equal scores by recency, newest first (AC2), one hit per session', () => {
    const store = openStore();
    const turns = [{ kind: 'assistant' as const, text: 'voucher stacking rules' }];
    const older = add(store, 'old', 'Same', '2026-10-01T00:00:00Z', turns);
    const newer = add(store, 'new', 'Same', '2026-11-20T00:00:00Z', turns);
    const both = add(store, 'twice', 'Unrelated', '2026-09-01T00:00:00Z', [
      { kind: 'user', text: 'voucher' },
      { kind: 'assistant', text: 'voucher voucher voucher' },
    ]);
    const hits = search(store, 'vouch');
    expect(hits.filter((h) => h.file !== both).map((h) => h.file)).toEqual([newer, older]);
    expect(hits.filter((h) => h.file === both)).toHaveLength(1);
  });

  it('replaces and removes a document', () => {
    const store = openStore();
    const file = add(store, 's1', 'A', '2026-11-01T00:00:00Z', [{ kind: 'user', text: 'alpha' }]);
    add(store, 's1', 'A', '2026-11-02T00:00:00Z', [{ kind: 'user', text: 'beta' }]);
    expect(store.count()).toBe(1);
    expect(search(store, 'alpha')).toEqual([]);
    expect(search(store, 'beta')).toHaveLength(1);
    expect(store.manifest()).toHaveLength(1);
    store.remove(file);
    expect(search(store, 'beta')).toEqual([]);
    expect(store.count()).toBe(0);
  });

  it('a read-only connection sees the writer commits; a missing index is not ready', () => {
    expect(() => openStore(true)).toThrow(IndexNotReadyError);
    const writer = openStore();
    const reader = openStore(true);
    add(writer, 's1', 'A', '2026-11-01T00:00:00Z', [{ kind: 'user', text: 'gamma' }]);
    expect(search(reader, 'gamma')).toHaveLength(1);
    expect(() => reader.remove('x')).toThrow(/read-only/);
  });

  it('rebuilds a corrupt index file', async () => {
    await fs.mkdir(path.dirname(dbFile), { recursive: true });
    writeFileSync(dbFile, 'this is not a database, just text that fills the sqlite header area');
    const store = openStore();
    expect(store.count()).toBe(0);
    add(store, 's1', 'A', '2026-11-01T00:00:00Z', [{ kind: 'user', text: 'delta' }]);
    expect(search(store, 'delta')).toHaveLength(1);
  });

  it('resets a v1 (S-31), v2 (S-32) or newer-schema index in place and reports it as fresh (AC5)', async () => {
    await fs.mkdir(path.dirname(dbFile), { recursive: true });
    for (const version of [1, 2, SCHEMA_VERSION + 1]) {
      const raw = new DatabaseSync(dbFile);
      raw.exec(`CREATE TABLE IF NOT EXISTS docs (id INTEGER PRIMARY KEY); PRAGMA user_version = ${version};`);
      raw.close();
      expect(() => openStore(true)).toThrow(IndexNotReadyError);
      const store = openStore();
      expect(store.fresh).toBe(true);
      expect(store.count()).toBe(0);
      expect(store.isComplete()).toBe(false);
      add(store, 's1', 'A', '2026-11-01T00:00:00Z', [{ kind: 'user', text: 'epsilon' }]);
      expect(search(store, 'epsilon')).toHaveLength(1);
      for (const s of open.splice(0)) s.close();
      const reopened = openStore();
      expect(reopened.fresh).toBe(false);
      expect(reopened.count()).toBe(1);
      for (const s of open.splice(0)) s.close();
    }
  });

  it('renames a document without touching its rows; reset empties everything', () => {
    const store = openStore();
    add(store, 's1', 'A', '2026-11-01T00:00:00Z', [{ kind: 'user', text: 'zeta' }]);
    const moved = path.join(dir, 'vault', 'archive', 's1.md');
    store.rename(store.manifest()[0]!.key, moved, true);
    expect(search(store, 'zeta').map((h) => [h.file, h.archived])).toEqual([[moved, true]]);
    expect(store.manifest().map((e) => e.file)).toEqual([moved]);
    store.setComplete(true);
    expect(store.isComplete()).toBe(true);
    store.reset();
    expect(store.count()).toBe(0);
    expect(store.isComplete()).toBe(false);
    expect(search(store, 'zeta')).toEqual([]);
  });

  it('keeps the PDF cache across reset, per stamp, and moves it with a rename (S-33)', () => {
    const store = openStore();
    const pdf = path.join(dir, 'vault', 'spec.pdf');
    const stamp = { mtime: 1_000, size: 42 };
    store.putPdfText(pdf, stamp, { status: 'text', pages: 2, text: 'minimum order value' });
    // Paths compare case-insensitively on Windows and macOS only (pathKey).
    const sameFile = process.platform === 'win32' || process.platform === 'darwin' ? pdf.toUpperCase() : pdf;
    expect(store.cachedPdfText(sameFile, stamp)).toEqual({
      status: 'text',
      pages: 2,
      text: 'minimum order value',
    });
    expect(store.cachedPdfText(pdf, { mtime: 1_001, size: 42 })).toBeUndefined();
    store.reset();
    expect(store.cachedPdfText(pdf, stamp)?.text).toBe('minimum order value');
    store.upsert(
      {
        kind: 'context',
        file: pdf,
        itemId: 'p/i',
        name: 'spec.pdf',
        textKind: 'pdf',
        updated: '',
        archived: false,
        rows: [],
      },
      stamp,
    );
    const moved = path.join(dir, 'vault', 'archive', 'spec.pdf');
    store.rename(store.manifest()[0]!.key, moved, true);
    expect(store.cachedPdfText(pdf, stamp)).toBeUndefined();
    expect(store.cachedPdfText(moved, stamp)?.status).toBe('text');
    store.remove(moved);
    expect(store.pdfCacheSize()).toBe(0);
  });
});
