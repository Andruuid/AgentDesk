// Archive and restore (S-15). No vscode import.
//
// Vault format (migration S-15): the `archive/` layout. `archive/` mirrors the
// live paths below the vault root, so every reader of the live layout reads
// the archive with `archiveRoot(root)` as its root:
//
//   archive/projects/<p>/project.md …                   a whole project
//   archive/projects/<p>/items/<item>/item.md …         one work item
//   archive/projects/<p>/items/<item>/sessions/<f>.md   one session of an item
//   archive/inbox/sessions/<f>.md                       one Inbox session
//
// The moved entity's own file gets `archived: true` (`project.md`, `item.md`
// or the session file); everything moved along with it keeps its flag. So a
// flag of `true` inside the archive means "archived on its own": restoring a
// project or an item leaves such items and sessions in the archive. The
// location is the truth, the flag a hint: the catalog treats everything under
// `archive/` as archived even when the flag could not be written. Restore
// moves back and sets `archived: false`. An item keeps its folder name, so its
// id `<p>/<folder>` stays the same in the archive (createItem never reuses an
// archived folder name). A session keeps its file name and `workItem`.
//
// Collisions: a target folder that already holds `project.md` / `item.md`
// gets `-2`, `-3`, …; one without (only left-over or archived-on-their-own
// sessions) is merged into. A session file name that is taken gets `-2`.
//
// Moves (Windows first): one folder rename, retried with backoff on
// EBUSY/EPERM/EACCES. If it still fails (a file inside is open), the folder is
// moved entry by entry; when an entry cannot be moved, every step done so far
// is undone in reverse, so nothing is half-moved, and the error names the
// locked file. Every move runs under the cross-window vault lock
// (`deps.vaultLock`, rule 3 of "Several windows, one vault"); pass
// `locked: true` when the caller already holds it (the auto-archive batch).

import { promises as fs, type Dirent, type Stats } from 'node:fs';
import * as path from 'node:path';
import { atomicWrite, isAtomicTempFile, isRetryableFsError, renameWithRetry, type AtomicFs } from './atomicWrite';
import { ITEM_FILE, ITEMS_DIR, SESSIONS_DIR, itemId, listItems, readItemEntry, type ItemEntry } from './itemRepo';
import {
  READ_CONCURRENCY,
  inboxSessionsDir,
  listSessionFiles,
  mapLimit,
  pathKey,
  readSessionEntry,
  sessionLocationOf,
  type SessionEntry,
  type SessionLocation,
} from './sessionRepo';
import { uniqueName } from './slug';
import { readProjectEntry, type ProjectEntry } from './vaultReader';
import { VaultWriteError, patchFrontMatter, type VaultWriteDeps } from './vaultWriter';

export const ARCHIVE_DIR = 'archive';
const PROJECTS_DIR = 'projects';
const PROJECT_FILE = 'project.md';

/** What to archive or restore. For restore, the paths name the archived location. */
export type ArchiveTarget =
  | { readonly kind: 'project'; readonly slug: string }
  | { readonly kind: 'item'; readonly projectSlug: string; readonly folder: string }
  | { readonly kind: 'session'; readonly file: string };

export interface MoveResult {
  readonly kind: ArchiveTarget['kind'];
  readonly from: string;
  readonly to: string;
  /** Where the entity is now; the inverse operation (Undo) takes it. */
  readonly target: ArchiveTarget;
  /** Problems that did not stop the move (the `archived` flag could not be written). */
  readonly warnings: readonly string[];
}

export interface MoveOptions {
  /** The caller already holds `deps.vaultLock` (auto-archive batch, Undo). */
  readonly locked?: boolean;
  /** Rename retry delays in ms (atomicWrite's default when omitted). */
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
  /** Test hook: the rename used for every move step. */
  readonly rename?: (from: string, to: string) => Promise<void>;
}

/** A move failed and was undone. `lockedPath` names the file another program holds open. */
export class ArchiveMoveError extends VaultWriteError {
  constructor(
    message: string,
    readonly lockedPath: string | undefined,
  ) {
    super(message);
    this.name = 'ArchiveMoveError';
  }
}

/** Restore needs `parent` (an archived item or project) restored first. */
export class RestoreParentError extends VaultWriteError {
  constructor(
    message: string,
    readonly parent: ArchiveTarget | undefined,
  ) {
    super(message);
    this.name = 'RestoreParentError';
  }
}

export function archiveRoot(root: string): string {
  return path.join(root, ARCHIVE_DIR);
}

/** True if `p` is `archive/` or below it (case/separator-insensitive on Windows). */
export function isInArchive(root: string, p: string): boolean {
  const a = pathKey(archiveRoot(root));
  const k = pathKey(p);
  return k === a || k.startsWith(a + path.sep);
}

/** The archived location of a live path (`projects/…` → `archive/projects/…`). */
export function toArchivePath(root: string, livePath: string): string {
  return path.join(archiveRoot(root), path.relative(root, livePath));
}

/** The live location of an archived path. */
export function fromArchivePath(root: string, archivedPath: string): string {
  return path.join(root, path.relative(archiveRoot(root), archivedPath));
}

// ---------------------------------------------------------------- reading (catalog)

export interface ArchivedTree {
  /** The archived project, when `project.md` is in the archive (whole project archived). */
  readonly project?: ProjectEntry;
  /** Items with `archived` forced to true. */
  readonly items: readonly ItemEntry[];
  /** Sessions with `archived` forced to true. */
  readonly sessions: readonly SessionEntry[];
}

/** Everything under `archive/` (catalog full load). */
export async function loadArchive(root: string): Promise<{
  projects: ProjectEntry[];
  items: ItemEntry[];
  sessions: SessionEntry[];
}> {
  const slugs = await listDirs(path.join(archiveRoot(root), PROJECTS_DIR));
  const [trees, inbox] = await Promise.all([
    Promise.all(slugs.map((s) => loadArchivedProject(root, s))),
    loadArchivedSessions([{ dir: inboxSessionsDir(archiveRoot(root)), itemId: undefined }]),
  ]);
  return {
    projects: trees.flatMap((t) => (t.project ? [t.project] : [])),
    items: trees.flatMap((t) => t.items),
    sessions: [...inbox, ...trees.flatMap((t) => t.sessions)],
  };
}

/** `archive/projects/<slug>/` with all its items and sessions (also those of folders without `item.md`). */
export async function loadArchivedProject(root: string, slug: string): Promise<ArchivedTree> {
  const aroot = archiveRoot(root);
  const [project, items, folders] = await Promise.all([
    readProjectEntry(aroot, slug),
    listItems(aroot, slug),
    listDirs(path.join(aroot, PROJECTS_DIR, slug, ITEMS_DIR)),
  ]);
  const sessions = await loadArchivedSessions(
    folders.map((f) => ({
      dir: path.join(aroot, PROJECTS_DIR, slug, ITEMS_DIR, f, SESSIONS_DIR),
      itemId: itemId(slug, f),
    })),
  );
  return { ...(project ? { project } : {}), items: items.map(asArchivedItem), sessions };
}

/** One archived item folder: `item.md` (if any) and its sessions. */
export async function loadArchivedItem(root: string, slug: string, folder: string): Promise<ArchivedTree> {
  const aroot = archiveRoot(root);
  const [item, sessions] = await Promise.all([
    readItemEntry(aroot, slug, folder),
    loadArchivedSessions([
      { dir: path.join(aroot, PROJECTS_DIR, slug, ITEMS_DIR, folder, SESSIONS_DIR), itemId: itemId(slug, folder) },
    ]),
  ]);
  return { items: item ? [asArchivedItem(item)] : [], sessions };
}

/** Session entries of archived `sessions/` folders, `archived` forced to true. */
export async function loadArchivedSessions(locations: readonly SessionLocation[]): Promise<SessionEntry[]> {
  const lists = await mapLimit(locations, READ_CONCURRENCY, async (loc) =>
    (await listSessionFiles(loc.dir)).map((file) => ({ file, itemId: loc.itemId })),
  );
  const entries = await mapLimit(lists.flat(), READ_CONCURRENCY, (f) => readArchivedSession(f.file, f.itemId));
  return entries.filter((e): e is SessionEntry => e !== undefined);
}

export async function readArchivedSession(
  file: string,
  itemIdOf: string | undefined,
): Promise<SessionEntry | undefined> {
  const entry = await readSessionEntry(file, itemIdOf);
  return entry && (entry.archived ? entry : { ...entry, archived: true });
}

/** Location of an archived `sessions/` folder or a file in one; undefined elsewhere. */
export function archivedSessionLocationOf(root: string, p: string): SessionLocation | undefined {
  return sessionLocationOf(archiveRoot(root), p);
}

function asArchivedItem(item: ItemEntry): ItemEntry {
  return item.archived ? item : { ...item, archived: true };
}

// ---------------------------------------------------------------- live check

export interface LiveSessionRef {
  readonly sessionId: string;
  /** Work item id the live session reports (a session not saved yet has no file). */
  readonly workItem?: string;
  readonly title?: string;
  /** Window that owns it. */
  readonly folder?: string;
}

/** What an archive/restore touches, for the live check. */
export type LiveScope =
  | { readonly kind: 'project'; readonly slug: string }
  | { readonly kind: 'item'; readonly id: string }
  | { readonly kind: 'session'; readonly id: string };

/**
 * The first live session inside `scope`, if any. `sessions` (the catalog's)
 * gives the item of a live session that reports none. Pure.
 */
export function findLiveSession(
  scope: LiveScope,
  live: readonly LiveSessionRef[],
  sessions: readonly Pick<SessionEntry, 'id' | 'itemId'>[],
): LiveSessionRef | undefined {
  const itemOf = new Map(sessions.map((s) => [s.id, s.itemId]));
  return live.find((e) => {
    if (scope.kind === 'session') return e.sessionId === scope.id;
    const item = e.workItem ?? itemOf.get(e.sessionId);
    if (!item) return false;
    return scope.kind === 'item' ? item === scope.id : item.startsWith(`${scope.slug}/`);
  });
}

// ---------------------------------------------------------------- moves

/** Moves `target` (live) into the archive. */
export function archive(
  root: string,
  target: ArchiveTarget,
  deps: VaultWriteDeps,
  opts: MoveOptions = {},
): Promise<MoveResult> {
  return underLock(deps, opts, () => archiveUnlocked(root, target, deps, opts));
}

/** Moves `target` (archived) back to its live place. */
export function restore(
  root: string,
  target: ArchiveTarget,
  deps: VaultWriteDeps,
  opts: MoveOptions = {},
): Promise<MoveResult> {
  return underLock(deps, opts, () => restoreUnlocked(root, target, deps, opts));
}

function underLock<T>(deps: VaultWriteDeps, opts: MoveOptions, fn: () => Promise<T>): Promise<T> {
  deps.writeLock.assertWritable();
  return opts.locked ? fn() : deps.vaultLock.withLock(fn);
}

async function archiveUnlocked(
  root: string,
  target: ArchiveTarget,
  deps: VaultWriteDeps,
  opts: MoveOptions,
): Promise<MoveResult> {
  const aroot = archiveRoot(root);
  if (target.kind === 'project') {
    const from = path.join(root, PROJECTS_DIR, target.slug);
    await mustBeDir(from, `The project folder "${target.slug}" does not exist.`);
    const to = await pickDir(path.join(aroot, PROJECTS_DIR), target.slug, PROJECT_FILE);
    await transfer(from, to, new Set(), deps, opts);
    const warnings = await setArchivedFlag(path.join(to, PROJECT_FILE), true, deps);
    return { kind: 'project', from, to, target: { kind: 'project', slug: path.basename(to) }, warnings };
  }
  if (target.kind === 'item') {
    const from = path.join(root, PROJECTS_DIR, target.projectSlug, ITEMS_DIR, target.folder);
    await mustBeDir(from, `The work item folder "${target.projectSlug}/${target.folder}" does not exist.`);
    const to = await pickDir(
      path.join(aroot, PROJECTS_DIR, target.projectSlug, ITEMS_DIR),
      target.folder,
      ITEM_FILE,
      path.dirname(from),
    );
    await transfer(from, to, new Set(), deps, opts);
    const warnings = await setArchivedFlag(path.join(to, ITEM_FILE), true, deps);
    return {
      kind: 'item',
      from,
      to,
      target: { kind: 'item', projectSlug: target.projectSlug, folder: path.basename(to) },
      warnings,
    };
  }
  const from = target.file;
  if (isInArchive(root, from) || !sessionLocationOf(root, from)) {
    throw new VaultWriteError(`${from} is not a session file of the vault.`);
  }
  await mustBeFile(from);
  const to = await freeFile(toArchivePath(root, path.dirname(from)), path.basename(from));
  await transfer(from, to, new Set(), deps, opts);
  const warnings = await setArchivedFlag(to, true, deps);
  return { kind: 'session', from, to, target: { kind: 'session', file: to }, warnings };
}

async function restoreUnlocked(
  root: string,
  target: ArchiveTarget,
  deps: VaultWriteDeps,
  opts: MoveOptions,
): Promise<MoveResult> {
  const aroot = archiveRoot(root);
  if (target.kind === 'project') {
    const from = path.join(aroot, PROJECTS_DIR, target.slug);
    await mustBeDir(from, `The archived project "${target.slug}" does not exist.`);
    const skip = await archivedOnTheirOwn(aroot, target.slug, undefined);
    const to = await pickDir(path.join(root, PROJECTS_DIR), target.slug, PROJECT_FILE);
    await transfer(from, to, skip, deps, opts);
    const warnings = await setArchivedFlag(path.join(to, PROJECT_FILE), false, deps);
    return { kind: 'project', from, to, target: { kind: 'project', slug: path.basename(to) }, warnings };
  }
  if (target.kind === 'item') {
    const { projectSlug, folder } = target;
    const from = path.join(aroot, PROJECTS_DIR, projectSlug, ITEMS_DIR, folder);
    await mustBeDir(from, `The archived work item "${projectSlug}/${folder}" does not exist.`);
    if (!(await exists(path.join(root, PROJECTS_DIR, projectSlug, PROJECT_FILE)))) {
      const archived = await exists(path.join(aroot, PROJECTS_DIR, projectSlug, PROJECT_FILE));
      throw new RestoreParentError(
        archived
          ? `The project "${projectSlug}" is archived; restore it first.`
          : `The project "${projectSlug}" no longer exists.`,
        archived ? { kind: 'project', slug: projectSlug } : undefined,
      );
    }
    const skip = await archivedOnTheirOwn(aroot, projectSlug, folder);
    const to = await pickDir(
      path.join(root, PROJECTS_DIR, projectSlug, ITEMS_DIR),
      folder,
      ITEM_FILE,
      path.dirname(from),
    );
    await transfer(from, to, skip, deps, opts);
    const warnings = await setArchivedFlag(path.join(to, ITEM_FILE), false, deps);
    return { kind: 'item', from, to, target: { kind: 'item', projectSlug, folder: path.basename(to) }, warnings };
  }
  const from = target.file;
  const loc = archivedSessionLocationOf(root, from);
  if (!loc) throw new VaultWriteError(`${from} is not an archived session file.`);
  await mustBeFile(from);
  const dir = fromArchivePath(root, loc.dir);
  if (loc.itemId) {
    const itemDirPath = path.dirname(dir);
    if (!(await exists(path.join(itemDirPath, ITEM_FILE)))) {
      const [projectSlug, ...rest] = loc.itemId.split('/');
      const folder = rest.join('/');
      const archived = await exists(path.join(toArchivePath(root, itemDirPath), ITEM_FILE));
      throw new RestoreParentError(
        archived
          ? `Its work item "${loc.itemId}" is archived; restore it first.`
          : `Its work item "${loc.itemId}" no longer exists; move the session to the Inbox or another item after restoring.`,
        archived ? { kind: 'item', projectSlug: projectSlug!, folder } : undefined,
      );
    }
  }
  const to = await freeFile(dir, path.basename(from));
  await transfer(from, to, new Set(), deps, opts);
  const warnings = await setArchivedFlag(to, false, deps);
  return { kind: 'session', from, to, target: { kind: 'session', file: to }, warnings };
}

/**
 * pathKeys below an archived project (`folder` undefined) or item that were
 * archived on their own (`archived: true`) and stay when it is restored.
 */
async function archivedOnTheirOwn(aroot: string, slug: string, folder: string | undefined): Promise<Set<string>> {
  const skip = new Set<string>();
  const itemsPath = path.join(aroot, PROJECTS_DIR, slug, ITEMS_DIR);
  let folders: string[];
  if (folder === undefined) {
    const flagged = new Set((await listItems(aroot, slug)).filter((i) => i.item?.archived).map((i) => i.folder));
    folders = [];
    for (const f of await listDirs(itemsPath)) {
      if (flagged.has(f)) skip.add(pathKey(path.join(itemsPath, f)));
      else folders.push(f);
    }
  } else {
    folders = [folder];
  }
  const files = (await Promise.all(folders.map((f) => listSessionFiles(path.join(itemsPath, f, SESSIONS_DIR))))).flat();
  const entries = await mapLimit(files, READ_CONCURRENCY, (f) => readSessionEntry(f, undefined));
  for (const e of entries) if (e?.archived) skip.add(pathKey(e.file));
  return skip;
}

/** `parent/name` unless a folder of that name already holds `marker`; then `name-2`, … (also free in `otherParent`). */
async function pickDir(parent: string, name: string, marker: string, otherParent?: string): Promise<string> {
  if (!(await exists(path.join(parent, name, marker)))) return path.join(parent, name);
  const taken = [...(await listNames(parent))];
  if (otherParent) taken.push(...(await listNames(otherParent)).filter((n) => n.toLowerCase() !== name.toLowerCase()));
  return path.join(parent, uniqueName(name, taken));
}

/** `dir/name`, or `dir/<base>-2<ext>`, … when taken (case-insensitive). */
async function freeFile(dir: string, name: string): Promise<string> {
  const names = await listNames(dir);
  if (!names.some((n) => n.toLowerCase() === name.toLowerCase())) return path.join(dir, name);
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  const taken = names
    .filter((n) => n.toLowerCase().endsWith(ext.toLowerCase()))
    .map((n) => n.slice(0, n.length - ext.length));
  return path.join(dir, `${uniqueName(base, taken)}${ext}`);
}

/** Writes `archived: <value>` into a moved entity's file. Never throws: problems come back as warnings. */
async function setArchivedFlag(file: string, value: boolean, deps: VaultWriteDeps): Promise<string[]> {
  try {
    const text = await fs.readFile(file, 'utf8');
    deps.writeLock.assertWritable();
    await atomicWrite(file, patchFrontMatter(text, { archived: value }, path.basename(file)), deps.atomic);
    return [];
  } catch (err) {
    return [`Could not set "archived: ${value}" in ${file}: ${message(err)}`];
  }
}

// ---------------------------------------------------------------- transactional move

type Step =
  | { readonly op: 'rename'; readonly from: string; readonly to: string }
  | { readonly op: 'mkdir'; readonly dir: string }
  | { readonly op: 'rmdir'; readonly dir: string };

interface MoveContext {
  readonly skip: ReadonlySet<string>;
  readonly log: Step[];
  rename(from: string, to: string): Promise<void>;
  assert(): void;
}

/** Moves `from` to `to` (merging into an existing folder), undoing every step if one fails. */
async function transfer(
  from: string,
  to: string,
  skip: ReadonlySet<string>,
  deps: VaultWriteDeps,
  opts: MoveOptions,
): Promise<void> {
  const fsApi: AtomicFs | undefined = opts.rename
    ? { writeNew: () => Promise.reject(new Error('unused')), remove: async () => undefined, rename: opts.rename }
    : undefined;
  const ctx: MoveContext = {
    skip,
    log: [],
    rename: (a, b) =>
      renameWithRetry(a, b, {
        ...(fsApi ? { fs: fsApi } : {}),
        ...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
      }),
    assert: () => deps.writeLock.assertWritable(),
  };
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await moveEntry(from, to, ctx);
  } catch (err) {
    const problems = await rollback(ctx);
    const undo = problems.length ? ` Undoing the move also failed: ${problems.join('; ')}` : '';
    if (err instanceof ArchiveMoveError) throw new ArchiveMoveError(`${err.message}${undo}`, err.lockedPath);
    throw new ArchiveMoveError(`Could not move ${from}: ${message(err)}. Nothing was moved.${undo}`, undefined);
  }
}

async function moveEntry(from: string, to: string, ctx: MoveContext): Promise<void> {
  ctx.assert();
  const source = await fs.lstat(from);
  const existing = await lstatOrUndefined(to);
  if (!source.isDirectory()) {
    const dest = existing ? await freeFile(path.dirname(to), path.basename(to)) : to;
    await renameStep(from, dest, ctx);
    return;
  }
  if (!existing && !hasSkipBelow(from, ctx.skip)) {
    try {
      await renameStep(from, to, ctx);
      return;
    } catch (err) {
      if (!(err instanceof ArchiveMoveError)) throw err;
      // A file inside is open: move entry by entry to find it (and undo on failure).
    }
  }
  let dest = to;
  if (existing && !existing.isDirectory()) dest = await freeFile(path.dirname(to), path.basename(to));
  if (!existing || dest !== to) {
    await fs.mkdir(dest);
    ctx.log.push({ op: 'mkdir', dir: dest });
  }
  for (const name of await fs.readdir(from)) {
    const child = path.join(from, name);
    if (isAtomicTempFile(name) || ctx.skip.has(pathKey(child))) continue;
    await moveEntry(child, path.join(dest, name), ctx);
  }
  try {
    await fs.rmdir(from);
    ctx.log.push({ op: 'rmdir', dir: from });
  } catch {
    // Entries that stay (archived on their own, temp files) or the folder itself is in use: leave it.
  }
}

async function renameStep(from: string, to: string, ctx: MoveContext): Promise<void> {
  ctx.assert();
  try {
    await ctx.rename(from, to);
  } catch (err) {
    if (!isRetryableFsError(err)) throw err;
    const code = (err as NodeJS.ErrnoException).code ?? 'in use';
    throw new ArchiveMoveError(
      `${from} is in use by another program (${code}), so nothing was moved. Close it and try again.`,
      from,
    );
  }
  ctx.log.push({ op: 'rename', from, to });
}

async function rollback(ctx: MoveContext): Promise<string[]> {
  const problems: string[] = [];
  for (const step of [...ctx.log].reverse()) {
    try {
      if (step.op === 'rename') await ctx.rename(step.to, step.from);
      else if (step.op === 'mkdir') await fs.rmdir(step.dir);
      else await fs.mkdir(step.dir);
    } catch (err) {
      if (step.op === 'rename') problems.push(`${step.to} is still there (${message(err)})`);
    }
  }
  return problems;
}

function hasSkipBelow(dir: string, skip: ReadonlySet<string>): boolean {
  if (!skip.size) return false;
  const k = pathKey(dir) + path.sep;
  for (const s of skip) if (s.startsWith(k)) return true;
  return false;
}

// ---------------------------------------------------------------- helpers

async function listDirs(dir: string): Promise<string[]> {
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  return dirents.filter((d) => d.isDirectory() && !isAtomicTempFile(d.name)).map((d) => d.name);
}

async function listNames(dir: string): Promise<string[]> {
  return fs.readdir(dir).catch(() => [] as string[]);
}

async function exists(p: string): Promise<boolean> {
  return (await lstatOrUndefined(p)) !== undefined;
}

async function lstatOrUndefined(p: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    throw err;
  }
}

async function mustBeDir(p: string, msg: string): Promise<void> {
  if (!(await lstatOrUndefined(p))?.isDirectory()) throw new VaultWriteError(msg);
}

async function mustBeFile(p: string): Promise<void> {
  if (!(await lstatOrUndefined(p))?.isFile()) throw new VaultWriteError(`The session file ${p} no longer exists.`);
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function message(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}
