// In-memory catalog of vault metadata (S-04, items S-06, labels S-08). No vscode import.
//
// Performance rule 3 ("Metadata, not files"): tree, board, Today, switcher
// and auto-archive read front-matter from here, never from disk. The
// catalog loads in the background, then applies batched watcher changes
// incrementally: only the affected `project.md` / `item.md` files are re-read.
// `agentdesk.json` is re-read when it changes; its `labels[]` are exposed
// for the tree and the board (S-10/S-11 need label colors).
//
// Extension points (later slices):
// - S-19 adds sessions as a new map with its own getters and a `sessions`
//   field on CatalogChange. Existing consumers keep working because they only
//   look at the fields they know.
// - A persistent cache can seed `load` from disk before the rescan without
//   touching consumers: they only see `ready()`, the getters and `onDidChange`.
//
// All mutations run on one serial queue; a newer `load` supersedes queued work.

import * as path from 'node:path';
import { isAtomicTempFile } from './atomicWrite';
import type { FileChange } from './changeBatcher';
import { VAULT_CONFIG_FILE, readVaultConfig, type Label } from './vaultConfig';
import { ITEM_FILE, ITEMS_DIR, compareItems, itemId, listItems, readItemEntry, type ItemEntry } from './itemRepo';
import { compareProjects, listProjects, readProjectEntry, vaultExists, type ProjectEntry } from './vaultReader';

/** Ids (project slugs, item ids `<slug>/<folder>`, later session ids) that changed in one update. */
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
  /** Present when at least one work item was added, changed or removed (ids `<slug>/<folder>`). */
  readonly items?: EntityDelta;
  /** True when `labels[]` of `agentdesk.json` changed. */
  readonly labels?: true;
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
  /** Work items of one project (archived included), sorted by key, then title. */
  itemsOf(projectSlug: string): readonly ItemEntry[];
  /** All work items of all projects (archived included). Unsorted. */
  allItems(): readonly ItemEntry[];
  /** One work item by id `<slug>/<folder>`. */
  item(id: string): ItemEntry | undefined;
  /**
   * Labels from `agentdesk.json` in file order. Empty when the file is
   * missing; the last valid list is kept while the file is invalid.
   */
  labels(): readonly Label[];
  onDidChange(listener: (change: CatalogChange) => void): CatalogDisposable;
}

export type CatalogErrorLogger = (message: string, err: unknown) => void;

interface State {
  readonly projects: Map<string, ProjectEntry>;
  readonly items: Map<string, ItemEntry>;
  readonly labels: readonly Label[];
}

export class Catalog implements CatalogReader {
  private _root: string | undefined;
  private _exists = false;
  private bySlug = new Map<string, ProjectEntry>();
  private byItem = new Map<string, ItemEntry>();
  private labelList: readonly Label[] = [];
  private sorted: readonly ProjectEntry[] | undefined;
  private itemsByProject: Map<string, readonly ItemEntry[]> | undefined;
  private allItemsList: readonly ItemEntry[] | undefined;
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

  itemsOf(projectSlug: string): readonly ItemEntry[] {
    if (!this.itemsByProject) {
      const groups = new Map<string, ItemEntry[]>();
      for (const item of this.byItem.values()) {
        const list = groups.get(item.projectSlug);
        if (list) list.push(item);
        else groups.set(item.projectSlug, [item]);
      }
      for (const list of groups.values()) list.sort(compareItems);
      this.itemsByProject = groups;
    }
    return this.itemsByProject.get(projectSlug) ?? [];
  }

  allItems(): readonly ItemEntry[] {
    this.allItemsList ??= [...this.byItem.values()];
    return this.allItemsList;
  }

  item(id: string): ItemEntry | undefined {
    return this.byItem.get(id);
  }

  labels(): readonly Label[] {
    return this.labelList;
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

  /**
   * Applies one batch from the watcher (or from a write in this window),
   * re-reading only affected `project.md` / `item.md` files.
   */
  applyChanges(changes: readonly FileChange[]): Promise<void> {
    const gen = this.generation;
    return this.enqueue(async () => {
      const root = this._root;
      if (gen !== this.generation || root === undefined) return;
      const plan = planChanges(root, changes);
      if (plan === 'ignore') return;
      if (plan === 'full' || !this._exists) return this.reload(root, gen);
      // A project.md that appears in a folder that already has items brings them along.
      for (const slug of plan.projects) if (!this.bySlug.has(slug)) plan.itemLists.add(slug);

      const [labels, projects, itemLists, items] = await Promise.all([
        plan.config ? this.readLabels(root) : this.labelList,
        Promise.all([...plan.projects].map(async (slug) => [slug, await readProjectEntry(root, slug)] as const)),
        Promise.all([...plan.itemLists].map(async (slug) => [slug, await listItems(root, slug)] as const)),
        Promise.all(
          [...plan.items].map(async (id) => {
            const [slug, folder] = splitId(id);
            return [id, await readItemEntry(root, slug, folder)] as const;
          }),
        ),
      ]);
      if (gen !== this.generation) return;

      const next: State = { projects: new Map(this.bySlug), items: new Map(this.byItem), labels };
      for (const [slug, entry] of projects) {
        if (entry) next.projects.set(slug, entry);
        else next.projects.delete(slug);
      }
      for (const [slug, list] of itemLists) {
        for (const [id, item] of next.items) if (item.projectSlug === slug) next.items.delete(id);
        for (const item of list) next.items.set(item.id, item);
      }
      for (const [id, entry] of items) {
        const [slug] = splitId(id);
        if (plan.itemLists.has(slug)) continue; // already re-listed above
        if (entry) next.items.set(id, entry);
        else next.items.delete(id);
      }
      // Items of a project that is gone go with it.
      for (const [id, item] of next.items) if (!next.projects.has(item.projectSlug)) next.items.delete(id);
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
    const [itemLists, labels] = await Promise.all([
      Promise.all(list.map((p) => listItems(root, p.slug))),
      exists ? this.readLabels(root, root === this._root) : [],
    ]);
    if (gen !== this.generation) return;
    this.commit(
      root,
      exists,
      {
        projects: new Map(list.map((p) => [p.slug, p])),
        items: new Map(itemLists.flat().map((i) => [i.id, i])),
        labels,
      },
      root !== this._root,
    );
  }

  /** Labels of `agentdesk.json`; an invalid or unreadable file keeps the current list (same root) or gives none. */
  private async readLabels(root: string, keepOnError = true): Promise<readonly Label[]> {
    try {
      const read = await readVaultConfig(root);
      if (read.config) return read.config.labels;
      this.logError(`Catalog: ${VAULT_CONFIG_FILE}: ${read.warning}`, undefined);
    } catch (err) {
      this.logError(`Catalog: cannot read ${VAULT_CONFIG_FILE}`, err);
    }
    return keepOnError ? this.labelList : [];
  }

  private commit(root: string, exists: boolean, next: State, reset: boolean): void {
    const projects = diff(this.bySlug, next.projects);
    const items = diff(this.byItem, next.items);
    const vaultExistsChanged = exists !== this._exists;
    const labels = JSON.stringify(this.labelList) !== JSON.stringify(next.labels);
    this._root = root;
    this.labelList = next.labels;
    this._exists = exists;
    this.bySlug = next.projects;
    this.byItem = next.items;
    if (projects) this.sorted = undefined;
    if (items) {
      this.itemsByProject = undefined;
      this.allItemsList = undefined;
    }
    if (!reset && !vaultExistsChanged && !projects && !items && !labels) return;
    this.emit({
      root,
      reset,
      vaultExistsChanged,
      ...(projects ? { projects } : {}),
      ...(items ? { items } : {}),
      ...(labels ? { labels: true as const } : {}),
    });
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

/** Work a watcher batch needs, short of a full reload. */
export interface ChangePlan {
  /** Project slugs whose `project.md` must be re-read. */
  readonly projects: Set<string>;
  /** Project slugs whose whole `items/` folder must be re-listed. */
  readonly itemLists: Set<string>;
  /** Item ids `<slug>/<folder>` whose `item.md` must be re-read. */
  readonly items: Set<string>;
  /** True when `agentdesk.json` must be re-read (labels). */
  config: boolean;
}

/**
 * Maps a batch to the work it needs: 'full' (vault root or `projects/` itself
 * changed), a ChangePlan, or 'ignore'. Temp files of atomicWrite, paths
 * outside the root and files inside an item folder other than `item.md`
 * (context/, sessions/: later slices) are ignored.
 *
 * - `agentdesk.json` at the root: re-read the vault config (labels)
 * - `projects/<slug>` (folder created/deleted/moved): project + its items
 * - `projects/<slug>/project.md`: the project only
 * - `projects/<slug>/items`: re-list that project's items
 * - `projects/<slug>/items/<folder>` or `…/<folder>/item.md`: that item only
 */
export function planChanges(root: string, changes: readonly FileChange[]): 'full' | 'ignore' | ChangePlan {
  const plan: ChangePlan = { projects: new Set(), itemLists: new Set(), items: new Set(), config: false };
  for (const change of changes) {
    if (isAtomicTempFile(change.path)) continue;
    const rel = path.relative(root, change.path);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    const parts = rel === '' ? [] : rel.split(/[\\/]+/);
    if (parts.length === 0) return 'full';
    if (parts.length === 1 && parts[0]!.toLowerCase() === VAULT_CONFIG_FILE) {
      plan.config = true;
      continue;
    }
    if (parts[0] !== 'projects') continue;
    if (parts.length === 1) return 'full';
    const slug = parts[1]!;
    if (parts.length === 2) {
      plan.projects.add(slug);
      plan.itemLists.add(slug);
    } else if (parts.length === 3 && parts[2] === 'project.md') {
      plan.projects.add(slug);
    } else if (parts[2] === ITEMS_DIR) {
      if (parts.length === 3) plan.itemLists.add(slug);
      else if (parts.length === 4 || (parts.length === 5 && parts[4] === ITEM_FILE)) {
        plan.items.add(itemId(slug, parts[3]!));
      }
    }
  }
  return plan.projects.size || plan.itemLists.size || plan.items.size || plan.config ? plan : 'ignore';
}

function splitId(id: string): [string, string] {
  const i = id.indexOf('/');
  return [id.slice(0, i), id.slice(i + 1)];
}

function diff<T>(prev: ReadonlyMap<string, T>, next: ReadonlyMap<string, T>): EntityDelta | undefined {
  const added: string[] = [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [id, entry] of next) {
    const old = prev.get(id);
    if (!old) added.push(id);
    else if (old !== entry && JSON.stringify(old) !== JSON.stringify(entry)) changed.push(id);
  }
  for (const id of prev.keys()) if (!next.has(id)) removed.push(id);
  return added.length || changed.length || removed.length ? { added, changed, removed } : undefined;
}
