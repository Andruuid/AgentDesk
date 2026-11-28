// In-memory catalog of vault metadata (S-04, items S-06, labels S-08). No vscode import.
//
// Performance rule 3 ("Metadata, not files"): tree, board, Today, switcher
// and auto-archive read front-matter from here, never from disk. The
// catalog loads in the background, then applies batched watcher changes
// incrementally: only the affected `project.md` / `item.md` files are re-read.
// `agentdesk.json` is re-read when it changes; its `labels[]` are exposed
// for the tree and the board (S-10/S-11 need label colors).
//
// Sessions (S-19): front-matter of every session file (first few KB each,
// see sessionRepo), keyed by `pathKey(file)`. Loaded with the items; watcher
// batches re-list one `sessions/` folder or re-read one file.
//
// Extension points (later slices):
// - A persistent cache can seed `load` from disk before the rescan without
//   touching consumers: they only see `ready()`, the getters and `onDidChange`.
//
// All mutations run on one serial queue; a newer `load` supersedes queued work.

import * as path from 'node:path';
import { isAtomicTempFile } from './atomicWrite';
import type { FileChange } from './changeBatcher';
import {
  ITEM_FILE,
  ITEMS_DIR,
  SESSIONS_DIR,
  compareItems,
  itemId,
  listItems,
  readItemEntry,
  type ItemEntry,
} from './itemRepo';
import {
  INBOX_DIR,
  READ_CONCURRENCY,
  compareSessions,
  inboxSessionsDir,
  isSessionFileName,
  itemSessionsDir,
  listSessionFiles,
  mapLimit,
  pathKey,
  readSessionEntry,
  sessionLocationOf,
  type SessionEntry,
  type SessionLocation,
} from './sessionRepo';
import { VAULT_CONFIG_FILE, readVaultConfig, type Label } from './vaultConfig';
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
  /** Present when at least one session file was added, changed or removed (ids `pathKey(file)`). */
  readonly sessions?: EntityDelta;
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
  /** Sessions of one work item (archived included), newest first. */
  sessionsOfItem(itemId: string): readonly SessionEntry[];
  /** Inbox sessions, newest first. */
  inboxSessions(): readonly SessionEntry[];
  /** All sessions, newest first. */
  allSessions(): readonly SessionEntry[];
  /** One session by file path (compared case/separator-insensitively on Windows). */
  sessionByFile(file: string): SessionEntry | undefined;
  /** One session by its front-matter `id`. */
  sessionById(id: string): SessionEntry | undefined;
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
  /** By pathKey(file). */
  readonly sessions: Map<string, SessionEntry>;
  readonly labels: readonly Label[];
}

const INBOX_KEY = '';

export class Catalog implements CatalogReader {
  private _root: string | undefined;
  private _exists = false;
  private bySlug = new Map<string, ProjectEntry>();
  private byItem = new Map<string, ItemEntry>();
  private labelList: readonly Label[] = [];
  private sorted: readonly ProjectEntry[] | undefined;
  private itemsByProject: Map<string, readonly ItemEntry[]> | undefined;
  private allItemsList: readonly ItemEntry[] | undefined;
  private bySession = new Map<string, SessionEntry>();
  private sessionGroups: Map<string, readonly SessionEntry[]> | undefined;
  private allSessionsList: readonly SessionEntry[] | undefined;
  private sessionIds: Map<string, SessionEntry> | undefined;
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

  sessionsOfItem(id: string): readonly SessionEntry[] {
    return this.groups().get(id) ?? [];
  }

  inboxSessions(): readonly SessionEntry[] {
    return this.groups().get(INBOX_KEY) ?? [];
  }

  allSessions(): readonly SessionEntry[] {
    this.allSessionsList ??= [...this.bySession.values()].sort(compareSessions);
    return this.allSessionsList;
  }

  sessionByFile(file: string): SessionEntry | undefined {
    return this.bySession.get(pathKey(file));
  }

  sessionById(id: string): SessionEntry | undefined {
    this.sessionIds ??= new Map([...this.bySession.values()].map((s) => [s.id, s]));
    return this.sessionIds.get(id);
  }

  private groups(): Map<string, readonly SessionEntry[]> {
    if (!this.sessionGroups) {
      const groups = new Map<string, SessionEntry[]>();
      for (const s of this.bySession.values()) {
        const key = s.itemId ?? INBOX_KEY;
        const list = groups.get(key);
        if (list) list.push(s);
        else groups.set(key, [s]);
      }
      for (const list of groups.values()) list.sort(compareSessions);
      this.sessionGroups = groups;
    }
    return this.sessionGroups;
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

      const next: State = {
        projects: new Map(this.bySlug),
        items: new Map(this.byItem),
        sessions: new Map(this.bySession),
        labels,
      };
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

      // Sessions: whole folders (new items, re-listed projects) or single files.
      const dirs = new Map<string, SessionLocation>();
      for (const loc of plan.sessionDirs) dirs.set(pathKey(loc.dir), loc);
      const relisted = new Set([...plan.itemLists, ...plan.projects]);
      for (const item of next.items.values()) {
        if (relisted.has(item.projectSlug) && !this.byItem.has(item.id)) {
          const loc = { dir: itemSessionsDir(item.dir), itemId: item.id };
          dirs.set(pathKey(loc.dir), loc);
        }
      }
      const files = [...plan.sessionFiles].filter((f) => !dirs.has(pathKey(f.dir)));
      const [lists, singles] = await Promise.all([
        loadSessionDirs([...dirs.values()]),
        mapLimit(files, READ_CONCURRENCY, async (f) => [f, await readSessionEntry(f.file, f.itemId)] as const),
      ]);
      if (gen !== this.generation) return;
      for (const [key, s] of next.sessions) if (dirs.has(pathKey(s.dir))) next.sessions.delete(key);
      for (const s of lists) next.sessions.set(pathKey(s.file), s);
      for (const [f, entry] of singles) {
        if (entry) next.sessions.set(pathKey(f.file), entry);
        else next.sessions.delete(pathKey(f.file));
      }
      // Sessions of an item that is gone go with it.
      for (const [key, s] of next.sessions) if (s.itemId && !next.items.has(s.itemId)) next.sessions.delete(key);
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
    const items = itemLists.flat();
    if (gen !== this.generation) return;
    const sessions = exists
      ? await loadSessionDirs([
          { dir: inboxSessionsDir(root), itemId: undefined },
          ...items.map((i) => ({ dir: itemSessionsDir(i.dir), itemId: i.id })),
        ])
      : [];
    if (gen !== this.generation) return;
    this.commit(
      root,
      exists,
      {
        projects: new Map(list.map((p) => [p.slug, p])),
        items: new Map(items.map((i) => [i.id, i])),
        sessions: new Map(sessions.map((s) => [pathKey(s.file), s])),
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
    const sessions = diff(this.bySession, next.sessions);
    const vaultExistsChanged = exists !== this._exists;
    const labels = JSON.stringify(this.labelList) !== JSON.stringify(next.labels);
    this._root = root;
    this.labelList = next.labels;
    this._exists = exists;
    this.bySlug = next.projects;
    this.byItem = next.items;
    this.bySession = next.sessions;
    if (sessions) {
      this.sessionGroups = undefined;
      this.allSessionsList = undefined;
      this.sessionIds = undefined;
    }
    if (projects) this.sorted = undefined;
    if (items) {
      this.itemsByProject = undefined;
      this.allItemsList = undefined;
    }
    if (!reset && !vaultExistsChanged && !projects && !items && !sessions && !labels) return;
    this.emit({
      root,
      reset,
      vaultExistsChanged,
      ...(projects ? { projects } : {}),
      ...(items ? { items } : {}),
      ...(sessions ? { sessions } : {}),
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
  /** `sessions/` folders to re-list (S-19). */
  readonly sessionDirs: Set<SessionLocation>;
  /** Single session files to re-read (S-19). */
  readonly sessionFiles: Set<SessionLocation & { readonly file: string }>;
  /** True when `agentdesk.json` must be re-read (labels). */
  config: boolean;
}

/**
 * Maps a batch to the work it needs: 'full' (vault root or `projects/` itself
 * changed), a ChangePlan, or 'ignore'. Temp files of atomicWrite, paths
 * outside the root and other files inside an item folder (context/) are
 * ignored.
 *
 * - `agentdesk.json` at the root: re-read the vault config (labels)
 * - `projects/<slug>` (folder created/deleted/moved): project + its items
 * - `projects/<slug>/project.md`: the project only
 * - `projects/<slug>/items`: re-list that project's items
 * - `projects/<slug>/items/<folder>`: that item and its sessions
 * - `…/<folder>/item.md`: that item only
 * - `…/<folder>/sessions`, `inbox`, `inbox/sessions`: re-list that sessions folder
 * - `…/sessions/<file>.md`: that session file only
 */
export function planChanges(root: string, changes: readonly FileChange[]): 'full' | 'ignore' | ChangePlan {
  const plan: ChangePlan = {
    projects: new Set(),
    itemLists: new Set(),
    items: new Set(),
    sessionDirs: new Set(),
    sessionFiles: new Set(),
    config: false,
  };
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
    if (parts[0] === INBOX_DIR) {
      if (parts.length === 1 || (parts.length === 2 && parts[1] === SESSIONS_DIR)) {
        plan.sessionDirs.add({ dir: inboxSessionsDir(root), itemId: undefined });
      } else if (parts.length === 3 && parts[1] === SESSIONS_DIR && isSessionFileName(parts[2]!)) {
        plan.sessionFiles.add({ ...sessionLocationOf(root, change.path)!, file: change.path });
      }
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
        if (parts.length === 4) plan.sessionDirs.add(sessionLocationOf(root, path.join(change.path, SESSIONS_DIR))!);
      } else if (parts[4] === SESSIONS_DIR && parts.length === 5) {
        plan.sessionDirs.add(sessionLocationOf(root, change.path)!);
      } else if (parts[4] === SESSIONS_DIR && parts.length === 6 && isSessionFileName(parts[5]!)) {
        plan.sessionFiles.add({ ...sessionLocationOf(root, change.path)!, file: change.path });
      }
    }
  }
  const any =
    plan.projects.size || plan.itemLists.size || plan.items.size || plan.sessionDirs.size || plan.sessionFiles.size || plan.config;
  return any ? plan : 'ignore';
}

/** Session entries of several folders, reading at most READ_CONCURRENCY files at once. */
async function loadSessionDirs(locations: readonly SessionLocation[]): Promise<SessionEntry[]> {
  const lists = await mapLimit(locations, READ_CONCURRENCY, async (loc) =>
    (await listSessionFiles(loc.dir)).map((file) => ({ file, itemId: loc.itemId })),
  );
  const entries = await mapLimit(lists.flat(), READ_CONCURRENCY, (f) => readSessionEntry(f.file, f.itemId));
  return entries.filter((e): e is SessionEntry => e !== undefined);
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
