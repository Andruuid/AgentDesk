// In-memory catalog of vault metadata (S-04). No vscode import.
//
// Performance rule 3 ("Metadata, not files"): tree, board, Today, switcher
// and auto-archive read front-matter from here, never from disk. The
// catalog loads in the background, then applies batched watcher changes
// incrementally: only the affected `project.md` files are re-read.
//
// Extension points (later slices):
// - S-06 / S-19 add items and sessions as new maps with their own getters and
//   an `items` / `sessions` field on CatalogChange. Existing consumers keep
//   working because they only look at the fields they know.
// - A persistent cache can seed `load` from disk before the rescan without
//   touching consumers: they only see `ready()`, the getters and `onDidChange`.
//
// All mutations run on one serial queue; a newer `load` supersedes queued work.

import * as path from 'node:path';
import { isAtomicTempFile } from './atomicWrite';
import type { FileChange } from './changeBatcher';
import { compareProjects, listProjects, readProjectEntry, vaultExists, type ProjectEntry } from './vaultReader';

/** Ids (project slugs, later item/session ids) that changed in one update. */
export interface EntityDelta {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface CatalogChange {
  /** Vault root the catalog now reflects. */
  readonly root: string;
  /** True when the catalog was rebuilt for a different root (vaultPath changed, first load). */
  readonly reset: boolean;
  /** True when the vault folder appeared or disappeared. */
  readonly vaultExistsChanged: boolean;
  /** Present when at least one project was added, changed or removed. */
  readonly projects?: EntityDelta;
}

export interface CatalogDisposable {
  dispose(): void;
}

/** What consumers read. Kept separate from the mutating methods the watcher uses. */
export interface CatalogReader {
  /** Root of the last completed load; undefined before the first. */
  readonly root: string | undefined;
  readonly vaultExists: boolean;
  /** Resolves when the first load and all queued updates have been applied. */
  ready(): Promise<void>;
  /** Projects sorted by name. */
  projects(): readonly ProjectEntry[];
  project(slug: string): ProjectEntry | undefined;
  onDidChange(listener: (change: CatalogChange) => void): CatalogDisposable;
}

export type CatalogErrorLogger = (message: string, err: unknown) => void;

export class Catalog implements CatalogReader {
  private _root: string | undefined;
  private _exists = false;
  private bySlug = new Map<string, ProjectEntry>();
  private sorted: readonly ProjectEntry[] | undefined;
  private queue: Promise<void> = Promise.resolve();
  private generation = 0;
  private loadedOnce = false;
  private readonly firstLoad: Promise<void>;
  private resolveFirstLoad!: () => void;
  private readonly listeners = new Set<(change: CatalogChange) => void>();

  constructor(private readonly logError: CatalogErrorLogger = () => undefined) {
    this.firstLoad = new Promise((resolve) => (this.resolveFirstLoad = resolve));
  }

  get root(): string | undefined {
    return this._root;
  }

  get vaultExists(): boolean {
    return this._exists;
  }

  ready(): Promise<void> {
    return this.loadedOnce ? this.queue : this.firstLoad.then(() => this.queue);
  }

  projects(): readonly ProjectEntry[] {
    this.sorted ??= [...this.bySlug.values()].sort(compareProjects);
    return this.sorted;
  }

  project(slug: string): ProjectEntry | undefined {
    return this.bySlug.get(slug);
  }

  onDidChange(listener: (change: CatalogChange) => void): CatalogDisposable {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  /** Full (re)load from `root`. Supersedes queued updates for the previous root. */
  load(root: string): Promise<void> {
    const gen = ++this.generation;
    return this.enqueue(async () => {
      if (gen === this.generation) await this.reload(root, gen);
    }, true);
  }

  /** Full rescan of the current root (Refresh command, after this window wrote projects). */
  refresh(): Promise<void> {
    return this._root === undefined ? this.ready() : this.load(this._root);
  }

  /** Applies one batch from the watcher, re-reading only affected `project.md` files. */
  applyChanges(changes: readonly FileChange[]): Promise<void> {
    const gen = this.generation;
    return this.enqueue(async () => {
      const root = this._root;
      if (gen !== this.generation || root === undefined) return;
      const plan = planChanges(root, changes);
      if (plan === 'ignore') return;
      if (plan === 'full' || !this._exists) return this.reload(root, gen);
      const entries = await Promise.all(
        [...plan].map(async (slug) => [slug, await readProjectEntry(root, slug)] as const),
      );
      if (gen !== this.generation) return;
      const next = new Map(this.bySlug);
      for (const [slug, entry] of entries) {
        if (entry) next.set(slug, entry);
        else next.delete(slug);
      }
      this.commit(root, this._exists, next, false);
    });
  }

  /** Stops events and drops queued work. */
  dispose(): void {
    this.generation++;
    this.listeners.clear();
  }

  private async reload(root: string, gen: number): Promise<void> {
    const exists = await vaultExists(root);
    const list = exists ? await listProjects(root) : [];
    if (gen !== this.generation) return;
    this.commit(root, exists, new Map(list.map((p) => [p.slug, p])), root !== this._root);
  }

  private commit(root: string, exists: boolean, next: Map<string, ProjectEntry>, reset: boolean): void {
    const projects = diff(this.bySlug, next);
    const vaultExistsChanged = exists !== this._exists;
    this._root = root;
    this._exists = exists;
    this.bySlug = next;
    if (projects) this.sorted = undefined;
    if (!reset && !vaultExistsChanged && !projects) return;
    this.emit({ root, reset, vaultExistsChanged, ...(projects ? { projects } : {}) });
  }

  private emit(change: CatalogChange): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(change);
      } catch (err) {
        this.logError('Catalog: change listener failed', err);
      }
    }
  }

  private enqueue(op: () => Promise<void>, isLoad = false): Promise<void> {
    const run = this.queue.then(op).catch((err: unknown) => this.logError('Catalog: update failed', err));
    this.queue = isLoad
      ? run.finally(() => {
          this.loadedOnce = true;
          this.resolveFirstLoad();
        })
      : run;
    return this.queue;
  }
}

/**
 * Maps a batch to the work it needs: 'full' (vault root or `projects/` itself
 * changed), a set of project slugs to re-read, or 'ignore'. Temp files of
 * atomicWrite and paths outside the root or below a project folder (items,
 * sessions: later slices) are ignored.
 */
export function planChanges(root: string, changes: readonly FileChange[]): 'full' | 'ignore' | Set<string> {
  const slugs = new Set<string>();
  for (const change of changes) {
    if (isAtomicTempFile(change.path)) continue;
    const rel = path.relative(root, change.path);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const parts = rel === '' ? [] : rel.split(/[\\/]+/);
    if (parts.length === 0) return 'full';
    if (parts[0] !== 'projects') continue;
    if (parts.length === 1) return 'full';
    const slug = parts[1]!;
    if (parts.length === 2 || (parts.length === 3 && parts[2] === 'project.md')) slugs.add(slug);
  }
  return slugs.size ? slugs : 'ignore';
}

function diff(
  prev: ReadonlyMap<string, ProjectEntry>,
  next: ReadonlyMap<string, ProjectEntry>,
): EntityDelta | undefined {
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [slug, entry] of next) {
    const old = prev.get(slug);
    if (!old) added.push(slug);
    else if (JSON.stringify(old) !== JSON.stringify(entry)) changed.push(slug);
  }
  for (const slug of prev.keys()) if (!next.has(slug)) removed.push(slug);
  return added.length || changed.length || removed.length ? { added, changed, removed } : undefined;
}
