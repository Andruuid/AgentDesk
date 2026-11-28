// Incremental index updates (S-32). Runs in the index worker (writer role)
// against an FtsStore and its manifest. No vscode import.
//
// Two entry points, both proportional to the change (performance rule 6):
// - `full(root)`: scans the whole vault (live and `archive/`): readdir +
//   stat only, compared with the manifest; only new or changed files are
//   read (AC1). Runs when the window becomes the writer, on a vault switch,
//   after a rebuild, and when a watcher storm is too big to handle per path.
// - `changes(root, batch)`: one ChangeBatcher batch (S-04) from the vault
//   watcher. Each path is stat'ed: a file is classified and re-read if its
//   stamp changed; a created folder is scanned; a vanished path drops every
//   manifest row below it. Hand edits are searchable within ~1 s (batcher
//   ≤ 0.5 s + one read), well inside AC2's 2 s.
//
// Moves (S-15 archive/restore): a file that appears at the archive mirror of
// a vanished path with the same mtime/size is renamed in the index (path and
// archived flag) without reading it (AC2; renames keep mtime). A folder move
// arrives as delete + create of the folder, possibly in two batches, so rows
// of vanished paths are held for `holdMs` before they are dropped; a create
// whose counterpart is still indexed but gone from disk counts as a move too.
//
// What is indexed (classifyPath): `inbox/sessions/*.md`,
// `projects/<p>/project.md`, `…/items/<f>/item.md`, `…/items/<f>/sessions/*.md`
// and every file in `…/items/<f>/context/` (depth ≤ 6), each also below
// `archive/`. Temp files of atomicWrite and dot-files are skipped.
//
// PDFs in `context/` (S-33): text from pdfText.ts (time-boxed, yields between
// pages), cached in the store by path + mtime + size, so an unchanged PDF is
// never parsed twice (also not by a rebuild). No text -> name only.

import { promises as fs, type Dirent, type Stats } from 'node:fs';
import * as path from 'node:path';
import { isAtomicTempFile } from '../vault/atomicWrite';
import { ARCHIVE_DIR, archiveRoot, fromArchivePath, isInArchive, toArchivePath } from '../vault/archiveRepo';
import type { FileChange } from '../vault/changeBatcher';
import { CONTEXT_DIR, ITEM_FILE, ITEMS_DIR, SESSIONS_DIR, itemId } from '../vault/itemRepo';
import { INBOX_DIR, isSessionFileName, mapLimit, pathKey } from '../vault/sessionRepo';
import type { FtsStore } from './ftsStore';
import {
  contextDocument,
  contextTextKind,
  itemDocument,
  projectDocument,
  sessionDocument,
  type DocKind,
  type IndexDoc,
} from './indexDocuments';
import {
  IndexManifest,
  planScan,
  sameStamp,
  type ManifestEntry,
  type ScanPlan,
  type ScannedFile,
} from './indexManifest';
import { extractPdfText } from './pdfText';

const PROJECTS_DIR = 'projects';
const PROJECT_FILE = 'project.md';
const MAX_CONTEXT_DEPTH = 6;
const IO_CONCURRENCY = 32;
const PROGRESS_EVERY_MS = 150;
/** How long rows of a vanished path wait for the other half of a move. */
export const DEFAULT_HOLD_MS = 1_500;

export interface PathInfo {
  readonly kind: DocKind;
  readonly archived: boolean;
  readonly projectSlug?: string;
  readonly itemId?: string;
  /** Context files: path inside `context/`, forward slashes. */
  readonly name?: string;
}

/** Vault-relative parts of `p` with `archive/` stripped; undefined outside the vault. */
function relParts(root: string, p: string): { parts: string[]; archived: boolean } | undefined {
  const rel = path.relative(root, p);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return undefined;
  const parts = rel === '' ? [] : rel.split(/[\\/]+/);
  if (parts[0] === ARCHIVE_DIR) return { parts: parts.slice(1), archived: true };
  return { parts, archived: false };
}

const skipName = (name: string): boolean => name.startsWith('.') || isAtomicTempFile(name);

/** What an indexable file is; undefined for everything else. */
export function classifyPath(root: string, file: string): PathInfo | undefined {
  const r = relParts(root, file);
  if (!r) return undefined;
  const { parts, archived } = r;
  const last = parts[parts.length - 1];
  if (!last || skipName(last)) return undefined;
  if (parts.length === 3 && parts[0] === INBOX_DIR && parts[1] === SESSIONS_DIR) {
    return isSessionFileName(last) ? { kind: 'session', archived } : undefined;
  }
  if (parts[0] !== PROJECTS_DIR || parts.length < 3) return undefined;
  const slug = parts[1]!;
  if (parts.length === 3) return last === PROJECT_FILE ? { kind: 'project', archived, projectSlug: slug } : undefined;
  if (parts[2] !== ITEMS_DIR || parts.length < 5) return undefined;
  const id = itemId(slug, parts[3]!);
  const base = { archived, projectSlug: slug, itemId: id };
  if (parts.length === 5) return last === ITEM_FILE ? { kind: 'item', ...base } : undefined;
  if (parts[4] === SESSIONS_DIR) {
    return parts.length === 6 && isSessionFileName(last) ? { kind: 'session', ...base } : undefined;
  }
  if (parts[4] === CONTEXT_DIR && parts.length <= 6 + MAX_CONTEXT_DEPTH) {
    if (parts.slice(5).some(skipName)) return undefined;
    return { kind: 'context', ...base, name: parts.slice(5).join('/') };
  }
  return undefined;
}

/** True if folder `dir` can contain indexable files (scans prune everything else). */
export function folderMayContain(root: string, dir: string): boolean {
  const r = relParts(root, dir);
  if (!r) return false;
  const p = r.parts;
  if (p.some(skipName)) return false;
  if (p.length === 0) return true;
  if (p[0] === INBOX_DIR) return p.length === 1 || (p.length === 2 && p[1] === SESSIONS_DIR);
  if (p[0] !== PROJECTS_DIR) return false;
  if (p.length <= 2) return true;
  if (p[2] !== ITEMS_DIR) return false;
  if (p.length <= 4) return true;
  if (p[4] === SESSIONS_DIR) return p.length === 5;
  return p[4] === CONTEXT_DIR && p.length <= 5 + MAX_CONTEXT_DEPTH;
}

/** Where a file would have come from by an archive or restore move. */
export function counterpartOf(root: string, file: string): string | undefined {
  if (!relParts(root, file)) return undefined;
  return isInArchive(root, file) ? fromArchivePath(root, file) : toArchivePath(root, file);
}

async function statOf(p: string): Promise<Stats | undefined> {
  try {
    return await fs.stat(p);
  } catch {
    return undefined;
  }
}

/** Every indexable file below `start` (a folder), with stamps. readdir + stat only. */
export async function scanTree(root: string, start: string): Promise<ScannedFile[]> {
  const files: string[] = [];
  let level = folderMayContain(root, start) ? [start] : [];
  while (level.length) {
    const lists = await mapLimit(level, IO_CONCURRENCY, async (dir) => {
      try {
        return { dir, entries: await fs.readdir(dir, { withFileTypes: true }) };
      } catch {
        return { dir, entries: [] as Dirent[] };
      }
    });
    const next: string[] = [];
    for (const { dir, entries } of lists) {
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (folderMayContain(root, p)) next.push(p);
        } else if (e.isFile() && classifyPath(root, p)) files.push(p);
      }
    }
    level = next;
  }
  const stats = await mapLimit(files, IO_CONCURRENCY, statOf);
  const out: ScannedFile[] = [];
  files.forEach((file, i) => {
    const st = stats[i];
    const info = classifyPath(root, file);
    if (st?.isFile() && info) out.push({ file, kind: info.kind, archived: info.archived, stamp: stampOf(st) });
  });
  return out;
}

function stampOf(st: Stats): { mtime: number; size: number } {
  return { mtime: st.mtimeMs, size: st.size };
}

export interface UpdaterHost {
  log(level: 'info' | 'warn' | 'error', message: string): void;
  /** Read progress of the running pass; `0 of 0` when it ends. */
  progress(done: number, total: number): void;
  /** True when the pass must stop (role lost, worker closing). */
  stopped(): boolean;
  /** Called between file reads, so queued searches run. Default: setImmediate. */
  yield?(): Promise<void>;
}

export interface UpdaterOptions {
  readonly holdMs?: number;
  readonly now?: () => number;
  /** PDF text extractor (tests count calls). Default: pdfText.ts. */
  readonly extractPdf?: typeof extractPdfText;
}

export class IndexUpdater {
  readonly manifest: IndexManifest;
  private readonly held = new Map<string, number>();
  private readonly holdMs: number;
  private readonly now: () => number;
  private readonly extractPdf: typeof extractPdfText;

  constructor(
    private readonly store: FtsStore,
    private readonly host: UpdaterHost,
    options: UpdaterOptions = {},
  ) {
    this.manifest = new IndexManifest(store.manifest());
    this.holdMs = options.holdMs ?? DEFAULT_HOLD_MS;
    this.now = options.now ?? Date.now;
    this.extractPdf = options.extractPdf ?? extractPdfText;
  }

  /** Empties the index (Rebuild Search Index); the next `full` re-reads everything. */
  reset(): void {
    this.store.reset();
    this.manifest.clear();
    this.held.clear();
  }

  /** Full pass over the vault at `root`. Returns the plan applied (tests, logs). */
  async full(root: string): Promise<ScanPlan | undefined> {
    const st = await statOf(root);
    if (!st?.isDirectory()) {
      this.host.log('info', `Search index: vault folder ${root} not found; index left as is.`);
      return undefined;
    }
    const scanned = [...(await scanTree(root, root))];
    if (this.host.stopped()) return undefined;
    const plan = planScan(this.manifest, scanned, { full: true, counterpart: (f) => counterpartOf(root, f) });
    this.held.clear();
    const finished = await this.apply(root, plan, 'now');
    if (finished) {
      this.store.setComplete(true);
      this.store.prunePdfCache();
    }
    return plan;
  }

  /** Applies one watcher batch. */
  async changes(root: string, batch: readonly FileChange[]): Promise<ScanPlan | undefined> {
    const byKey = new Map<string, FileChange>();
    for (const c of batch) byKey.set(pathKey(c.path), c);
    const scanned: ScannedFile[] = [];
    const vanished = new Map<string, ManifestEntry>();
    await mapLimit([...byKey.values()], IO_CONCURRENCY, async (c) => {
      const st = await statOf(c.path);
      if (!st) {
        for (const e of this.manifest.under(c.path)) vanished.set(e.key, e);
        return;
      }
      if (st.isDirectory()) {
        // A folder's own "changed" says nothing; created (or deleted + re-created) means scan it.
        if (c.kind !== 'changed') scanned.push(...(await scanTree(root, c.path)));
        return;
      }
      const info = st.isFile() ? classifyPath(root, c.path) : undefined;
      if (info) scanned.push({ file: c.path, kind: info.kind, archived: info.archived, stamp: stampOf(st) });
    });
    if (this.host.stopped()) return undefined;
    // A create whose counterpart is still indexed but gone from disk (the delete is not reported yet).
    await mapLimit(scanned, IO_CONCURRENCY, async (f) => {
      if (this.manifest.get(f.file)) return;
      const from = counterpartOf(root, f.file);
      const old = from === undefined ? undefined : this.manifest.get(from);
      if (old && !vanished.has(old.key) && sameStamp(old, f.stamp) && !(await statOf(old.file))) {
        vanished.set(old.key, old);
      }
    });
    for (const k of this.held.keys()) {
      const e = this.manifest.get(k);
      if (e) vanished.set(k, e);
      else this.held.delete(k);
    }
    const plan = planScan(this.manifest, scanned, {
      full: false,
      vanished: vanished.values(),
      counterpart: (f) => counterpartOf(root, f),
    });
    await this.apply(root, plan, 'hold');
    return plan;
  }

  /** When the next held row is due (ms timestamp); undefined when none is held. */
  nextHeldDeadline(): number | undefined {
    let min: number | undefined;
    for (const d of this.held.values()) min = min === undefined ? d : Math.min(min, d);
    return min;
  }

  /** Drops held rows whose time is up and whose file is still gone. */
  async flushHeld(): Promise<void> {
    const now = this.now();
    for (const [key, deadline] of [...this.held]) {
      if (deadline > now) continue;
      this.held.delete(key);
      const e = this.manifest.get(key);
      if (e && !(await statOf(e.file))) this.drop(key);
    }
  }

  private drop(key: string): void {
    this.store.remove(key);
    this.manifest.delete(key);
  }

  /** Applies a plan; false when it was cut short. */
  private async apply(root: string, plan: ScanPlan, removal: 'now' | 'hold'): Promise<boolean> {
    for (const { from, to } of plan.moves) {
      this.store.rename(from.key, to.file, to.archived);
      this.manifest.delete(from.key);
      this.manifest.set(entryOf(to));
      this.held.delete(from.key);
    }
    const deadline = this.now() + this.holdMs;
    for (const e of plan.removed) {
      if (removal === 'now') this.drop(e.key);
      else if (!this.held.has(e.key)) this.held.set(e.key, deadline);
    }

    // Projects first: their names go into the item rows.
    const reads = [...plan.read].sort((a, b) => Number(b.kind === 'project') - Number(a.kind === 'project'));
    const queued = new Set(reads.map((f) => pathKey(f.file)));
    let done = 0;
    let lastPost = 0;
    const yieldNow = this.host.yield ?? (() => new Promise<void>((r) => setImmediate(r)));
    if (reads.length) this.host.progress(0, reads.length);
    for (let i = 0; i < reads.length; i++) {
      if (this.host.stopped()) return false;
      const f = reads[i]!;
      const renamed = await this.read(root, f);
      if (renamed) {
        // A project's name changed: its items' rows carry the name.
        for (const e of this.manifest.under(path.join(path.dirname(f.file), ITEMS_DIR))) {
          if (e.kind !== 'item' || queued.has(e.key)) continue;
          queued.add(e.key);
          reads.push({ file: e.file, kind: 'item', archived: e.archived, stamp: { mtime: -1, size: -1 } });
        }
      }
      done++;
      const now = Date.now();
      if (now - lastPost >= PROGRESS_EVERY_MS || done === reads.length) {
        lastPost = now;
        this.host.progress(done, reads.length);
      }
      await yieldNow();
    }
    return !this.host.stopped();
  }

  /** Reads and indexes one file; true when it was a project whose name changed. */
  private async read(root: string, f: ScannedFile): Promise<boolean> {
    const info = classifyPath(root, f.file);
    if (!info) return false;
    try {
      let stamp = f.stamp;
      if (stamp.mtime < 0) {
        const st = await statOf(f.file);
        if (!st) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        stamp = stampOf(st);
      }
      const before = info.kind === 'project' ? this.store.projectName(f.file) : undefined;
      const doc = await this.document(root, f.file, info, stamp);
      this.store.upsert(doc, stamp);
      this.manifest.set(entryOf({ ...f, stamp }));
      return doc.kind === 'project' && before !== doc.name;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.drop(pathKey(f.file));
      else this.host.log('warn', `Search index: skipped ${f.file}: ${String(err)}`);
      return false;
    }
  }

  private async document(
    root: string,
    file: string,
    info: PathInfo,
    stamp: { mtime: number; size: number },
  ): Promise<IndexDoc> {
    switch (info.kind) {
      case 'session': {
        const id = path.basename(file).replace(/\.md$/i, '');
        const text = await fs.readFile(file, 'utf8');
        return sessionDocument(
          { file, id, title: id, updated: '', archived: info.archived, itemId: info.itemId },
          text,
        );
      }
      case 'item': {
        const text = await fs.readFile(file, 'utf8');
        const slug = info.projectSlug!;
        return itemDocument(
          {
            file,
            itemId: info.itemId!,
            projectSlug: slug,
            projectName: this.projectNameOf(root, slug, info.archived),
            archived: info.archived,
          },
          text,
        );
      }
      case 'context': {
        const textKind = contextTextKind(file, stamp.size);
        const text =
          textKind === 'text'
            ? await fs.readFile(file, 'utf8')
            : textKind === 'pdf'
              ? await this.pdfText(file, stamp)
              : undefined;
        return contextDocument(
          { file, itemId: info.itemId!, name: info.name!, archived: info.archived, mtime: stamp.mtime },
          textKind,
          text,
        );
      }
      case 'project':
        return projectDocument(
          { file, slug: info.projectSlug!, archived: info.archived },
          await fs.readFile(file, 'utf8'),
        );
    }
  }

  /** Text of a PDF: from the cache when its stamp is unchanged (AC4), else extracted and cached. */
  private async pdfText(file: string, stamp: { mtime: number; size: number }): Promise<string | undefined> {
    const cached = this.store.cachedPdfText(file, stamp);
    if (cached) return cached.text || undefined;
    const data = await fs.readFile(file);
    const result = await this.extractPdf(data, { yield: this.host.yield });
    if (result.reason?.startsWith('error')) {
      this.host.log('warn', `Search index: no text from ${file} (${result.reason}); indexed by name.`);
    } else if (result.reason) {
      this.host.log(
        'info',
        `Search index: ${file}: text of ${result.read} of ${result.pages} pages (${result.reason}).`,
      );
    }
    this.store.putPdfText(file, stamp, result);
    return result.text || undefined;
  }

  /** The project's name: its own `project.md` (archived or live), else the other one, else the slug. */
  private projectNameOf(root: string, slug: string, archived: boolean): string {
    const live = path.join(root, PROJECTS_DIR, slug, PROJECT_FILE);
    const arch = path.join(archiveRoot(root), PROJECTS_DIR, slug, PROJECT_FILE);
    const [first, second] = archived ? [arch, live] : [live, arch];
    return this.store.projectName(first) ?? this.store.projectName(second) ?? slug;
  }
}

function entryOf(f: ScannedFile): ManifestEntry {
  return { key: pathKey(f.file), file: f.file, kind: f.kind, archived: f.archived, ...f.stamp };
}
