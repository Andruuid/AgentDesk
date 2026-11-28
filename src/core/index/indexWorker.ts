// Search index worker (S-31, S-32), bundled as its own esbuild entry
// (`dist/indexWorker.js`) and run in a `worker_threads` Worker, so building
// and updating the index never blocks the extension host (performance rule 4).
// No vscode import.
//
// One worker per window. The window holding `index.lock` makes it the writer
// (`role` writer: opens the DB read-write and applies `sync` / `rebuild`
// through an IndexUpdater); the others are readers (read-only connection,
// `search` only). Between files of a pass the worker yields to its event
// loop, so a `search` is answered with the rows committed so far (partial
// results while indexing). Each file is its own transaction.
//
// Watcher storms (a large move or a git checkout in the vault): batches that
// arrive while a pass runs are merged into one pending job (per path, last
// event wins); when it holds more than STORM_PATHS paths it becomes a full
// pass, which only stats unchanged files. Reads are processed one file at a
// time with yields in between, so the worker stays responsive.
//
// Search: FTS hits plus fuzzy name hits (nameIndex.ts), merged in
// searchQuery.ts. The name index is rebuilt from the DB when it changed.

import { parentPort, workerData } from 'node:worker_threads';
import type { FileChange } from '../vault/changeBatcher';
import { pathKey } from '../vault/sessionRepo';
import { FtsStore, IndexNotReadyError, removeDatabaseFiles, SCHEMA_VERSION } from './ftsStore';
import type { FromWorker, ToWorker, WorkerInit } from './indexProtocol';
import { IndexUpdater } from './indexUpdater';
import { NameIndex } from './nameIndex';
import { searchAll } from './searchQuery';

/** A pending incremental job larger than this becomes a full pass. */
const STORM_PATHS = 2_000;

const port = parentPort;
if (!port) throw new Error('indexWorker must run in a worker thread.');
const { dbFile } = workerData as WorkerInit;

let writer = false;
let store: FtsStore | undefined;
let updater: IndexUpdater | undefined;
const names = new NameIndex();
let closed = false;

interface Job {
  root: string;
  full: boolean;
  rebuild: boolean;
  flushHeld: boolean;
  changes: Map<string, FileChange>;
}
let pending: Job | undefined;
let running = false;
let heldTimer: ReturnType<typeof setTimeout> | undefined;
let lastRoot: string | undefined;

const post = (m: FromWorker): void => port.postMessage(m);
const log = (level: 'info' | 'warn' | 'error', message: string): void => post({ type: 'log', level, message });

function getStore(): FtsStore | undefined {
  if (store) return store;
  try {
    store = FtsStore.open(dbFile, { readOnly: !writer });
    if (store.fresh) log('info', `Search index: created schema v${SCHEMA_VERSION}; building it in the background.`);
  } catch (err) {
    if (!(err instanceof IndexNotReadyError)) log('error', `Search index: cannot open ${dbFile}: ${String(err)}`);
    return undefined;
  }
  return store;
}

function getUpdater(): IndexUpdater | undefined {
  const s = getStore();
  if (!s || s.readOnly) return undefined;
  updater ??= new IndexUpdater(s, {
    log,
    progress: (done, total) => post({ type: 'progress', done, total }),
    stopped: () => !writer || closed,
  });
  return updater;
}

function closeStore(): void {
  try {
    store?.close();
  } catch {
    // already closed
  }
  store = undefined;
  updater = undefined;
  names.clear();
}

function job(root: string): Job {
  if (!pending || pending.root !== root) {
    // A different vault supersedes everything queued for the old one.
    const carry = pending?.rebuild ?? false;
    pending = { root, full: pending !== undefined, rebuild: carry, flushHeld: false, changes: new Map() };
  }
  return pending;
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
    case 'sync': {
      if (!writer) return;
      const j = job(m.root);
      if (m.full) {
        j.full = true;
        j.changes.clear();
      } else if (!j.full) {
        for (const c of m.changes ?? []) j.changes.set(pathKey(c.path), c);
        if (j.changes.size > STORM_PATHS) {
          j.full = true;
          j.changes.clear();
        }
      }
      void drain();
      return;
    }
    case 'rebuild': {
      if (!writer) return;
      const j = job(m.root);
      j.rebuild = true;
      j.full = true;
      j.changes.clear();
      void drain();
      return;
    }
    case 'search':
      search(m.id, m.query, m.limit);
      return;
    case 'close':
      closed = true;
      if (heldTimer) clearTimeout(heldTimer);
      closeStore();
      port.close();
      return;
  }
});

function search(id: number, query: string, limit: number): void {
  let s = getStore();
  if (s?.readOnly && !s.schemaIsCurrent()) {
    // The writer migrated the file meanwhile: reopen.
    closeStore();
    s = getStore();
  }
  if (!s) {
    post({ type: 'result', id, hits: [], notReady: true });
    return;
  }
  try {
    names.refresh(s);
    post({ type: 'result', id, hits: searchAll(s, names, query, { limitPerType: limit }), partial: !s.isComplete() });
  } catch (err) {
    // A reader's connection can go stale when the writer rebuilt the file: reopen next time.
    if (s.readOnly) closeStore();
    post({ type: 'result', id, hits: [], error: String(err) });
  }
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (pending && writer && !closed) {
      const j = pending;
      pending = undefined;
      try {
        await runJob(j);
      } catch (err) {
        log('error', `Search index: update failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        if (isCorruption(err)) recoverFromCorruption(j.root);
      }
    }
  } finally {
    running = false;
    // Idle (also after a pass cut short by a role change): `0 of 0`.
    post({ type: 'progress', done: 0, total: 0 });
    scheduleHeld();
  }
}

async function runJob(j: Job): Promise<void> {
  const u = getUpdater();
  if (!u) return;
  lastRoot = j.root;
  if (j.rebuild) {
    log('info', 'Search index: rebuilding.');
    u.reset();
    names.clear();
  }
  if (j.full) await u.full(j.root);
  else if (j.changes.size) await u.changes(j.root, [...j.changes.values()]);
  if (j.flushHeld) await u.flushHeld();
}

/** Rows of vanished paths are dropped once their hold time is up (see indexUpdater.ts). */
function scheduleHeld(): void {
  if (heldTimer) clearTimeout(heldTimer);
  heldTimer = undefined;
  const due = updater?.nextHeldDeadline();
  if (due === undefined || !lastRoot || closed) return;
  const root = lastRoot;
  heldTimer = setTimeout(
    () => {
      heldTimer = undefined;
      if (!writer || closed) return;
      job(root).flushHeld = true;
      void drain();
    },
    Math.max(0, due - Date.now()) + 10,
  );
  heldTimer.unref?.();
}

function isCorruption(err: unknown): boolean {
  return /malformed|not a database|corrupt/i.test(String((err as Error)?.message ?? err));
}

let recoveries = 0;
function recoverFromCorruption(root: string): void {
  if (++recoveries > 2) return; // give up until the next start rather than loop
  closeStore();
  try {
    removeDatabaseFiles(dbFile);
  } catch (err) {
    log('warn', `Search index: cannot delete the damaged index (${String(err)}); resetting it in place.`);
  }
  // Reopening recreates (or resets) the file; then rebuild from the vault.
  job(root).full = true;
  job(root).rebuild = true;
}
