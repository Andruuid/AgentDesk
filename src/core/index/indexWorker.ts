// Search index worker (S-31), bundled as its own esbuild entry
// (`dist/indexWorker.js`) and run in a `worker_threads` Worker, so building
// and updating the index never blocks the extension host (performance rule 4).
// No vscode import.
//
// One worker per window. The window holding `index.lock` makes it the writer
// (`role` writer: opens the DB read-write and applies `sync` messages); the
// others are readers (read-only connection, `search` only). Between files of
// a build pass the worker yields to its event loop, so a `search` is answered
// with the rows committed so far (partial results while indexing, AC4). Each
// file is its own transaction.

import { promises as fs } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { pathKey } from '../vault/sessionRepo';
import { FtsStore, IndexNotReadyError, stampOf } from './ftsStore';
import { sessionDocument, type SessionRef } from './indexDocuments';
import type { FromWorker, ToWorker, WorkerInit } from './indexProtocol';

const PROGRESS_EVERY_MS = 150;
const STAT_BATCH = 32;

const port = parentPort;
if (!port) throw new Error('indexWorker must run in a worker thread.');
const { dbFile } = workerData as WorkerInit;

let writer = false;
let store: FtsStore | undefined;
let closed = false;

interface Pending {
  full?: readonly SessionRef[];
  changed: Map<string, SessionRef>;
  removed: Set<string>;
}
let pending: Pending | undefined;
let running = false;

const post = (m: FromWorker): void => port.postMessage(m);
const log = (level: 'info' | 'warn' | 'error', message: string): void => post({ type: 'log', level, message });

function getStore(): FtsStore | undefined {
  if (store) return store;
  try {
    store = FtsStore.open(dbFile, { readOnly: !writer });
  } catch (err) {
    if (!(err instanceof IndexNotReadyError)) log('error', `Search index: cannot open ${dbFile}: ${String(err)}`);
    return undefined;
  }
  return store;
}

function closeStore(): void {
  try {
    store?.close();
  } catch {
    // already closed
  }
  store = undefined;
}

port.on('message', (m: ToWorker) => {
  switch (m.type) {
    case 'role':
      if (m.writer !== writer) {
        writer = m.writer;
        closeStore();
        if (!writer) pending = undefined;
      }
      return;
    case 'sync':
      if (!writer) return;
      pending ??= { changed: new Map(), removed: new Set() };
      if (m.full) {
        pending = { full: m.full, changed: new Map(), removed: new Set() };
      }
      for (const r of m.changed ?? []) {
        pending.changed.set(pathKey(r.file), r);
        pending.removed.delete(pathKey(r.file));
      }
      for (const k of m.removed ?? []) {
        pending.removed.add(pathKey(k));
        pending.changed.delete(pathKey(k));
      }
      void runSync();
      return;
    case 'search':
      search(m.id, m.query, m.limit);
      return;
    case 'close':
      closed = true;
      closeStore();
      port.close();
      return;
  }
});

function search(id: number, query: string, limit: number): void {
  const s = getStore();
  if (!s) {
    post({ type: 'result', id, hits: [], notReady: true });
    return;
  }
  try {
    post({ type: 'result', id, hits: s.search(query, limit) });
  } catch (err) {
    // A reader's connection can go stale when the writer rebuilt the file: reopen next time.
    if (s.readOnly) closeStore();
    post({ type: 'result', id, hits: [], error: String(err) });
  }
}

async function runSync(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pending && writer && !closed) {
      const job = pending;
      pending = undefined;
      await syncPass(job);
    }
  } catch (err) {
    log('error', `Search index: update failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  } finally {
    running = false;
    // Idle (also after a pass cut short by a role change): `0 of 0`.
    post({ type: 'progress', done: 0, total: 0 });
  }
}

async function syncPass(job: Pending): Promise<void> {
  const s = getStore();
  if (!s) return;
  const todo: { ref: SessionRef; stamp: { mtime: number; size: number } }[] = [];
  const known = s.stamps();

  for (const k of job.removed) s.remove(k);
  let refs: readonly SessionRef[] = [...job.changed.values()];
  if (job.full) {
    const wanted = new Set(job.full.map((r) => pathKey(r.file)));
    for (const k of known.keys()) if (!wanted.has(k)) s.remove(k);
    refs = job.full;
  }
  // Stat in small parallel batches; unchanged files are skipped (full pass only).
  for (let i = 0; i < refs.length; i += STAT_BATCH) {
    const batch = refs.slice(i, i + STAT_BATCH);
    const stamps = await Promise.all(batch.map((r) => stampOf(r.file)));
    batch.forEach((ref, j) => {
      const stamp = stamps[j];
      const key = pathKey(ref.file);
      if (!stamp) {
        if (known.has(key)) s.remove(key);
        return;
      }
      const old = known.get(key);
      if (job.full && old && old.mtime === stamp.mtime && old.size === stamp.size) return;
      todo.push({ ref, stamp });
    });
    if (!writer || closed) return;
  }

  const total = todo.length;
  if (total === 0) return;
  let done = 0;
  let lastPost = 0;
  post({ type: 'progress', done, total });
  for (const { ref, stamp } of todo) {
    if (!writer || closed) return;
    try {
      const text = await fs.readFile(ref.file, 'utf8');
      s.upsert(sessionDocument(ref, text), stamp);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') s.remove(ref.file);
      else log('warn', `Search index: skipped ${ref.file}: ${String(err)}`);
    }
    done++;
    const now = Date.now();
    if (now - lastPost >= PROGRESS_EVERY_MS || done === total) {
      lastPost = now;
      post({ type: 'progress', done, total });
    }
    // Let queued `search` messages run between files.
    await new Promise<void>((r) => setImmediate(r));
  }
}
