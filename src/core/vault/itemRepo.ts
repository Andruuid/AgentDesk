// Work items in the vault (S-06), format v1. No vscode import.
//
// Layout: `projects/<slug>/items/<folder>/` with `item.md`, `context/` and
// `sessions/`. The folder name (`SHOP-482-checkout-discount-codes`) is fixed
// at creation; renaming an item changes only `title`.
//
// `item.md` front-matter v1: key, title, phase, phaseChangedAt, labels[],
// branch, worktree, pinned[], created, updated, archived. The body holds the
// user's notes and is preserved byte-for-byte by every update. Unknown keys
// and YAML comments survive updates (hand edits, newer versions).
//
// Writes: `writeLock.assertWritable()` + atomicWrite. `item.md` is a
// single-file write, so no vault lock: the last write wins. A new folder is
// claimed with a non-recursive mkdir, so two windows creating the same item
// at once get `-2` instead of sharing a folder.
//
// Reusable by S-28 ("from ticket text"): `createItem` takes key, title,
// phase, branch, worktree and an optional body; callers add files to
// `context/` themselves.

import { promises as fs, type Dirent } from 'node:fs';
import * as path from 'node:path';
import { parseDocument, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { atomicWrite, isAtomicTempFile } from './atomicWrite';
import { splitFrontMatter } from './frontMatter';
import { itemFolderName, uniqueName } from './slug';
import { patchFrontMatter, projectDir, VaultWriteError, type VaultWriteDeps } from './vaultWriter';

export const ITEM_FILE = 'item.md';
export const ITEMS_DIR = 'items';
export const CONTEXT_DIR = 'context';
export const SESSIONS_DIR = 'sessions';

const text = z.union([z.string(), z.number().transform(String)]);
const timestamp = z.union([z.string(), z.date().transform((d) => d.toISOString())]);

/** `item.md` front-matter, vault format v1. Unknown keys are kept. */
export const itemFrontMatterSchema = z
  .object({
    key: text.optional(),
    title: text.pipe(z.string().trim().min(1)),
    phase: text.optional(),
    phaseChangedAt: timestamp.optional(),
    labels: z.array(text).default([]),
    branch: text.optional(),
    worktree: text.optional(),
    pinned: z.array(text).default([]),
    created: timestamp.optional(),
    updated: timestamp.optional(),
    archived: z.boolean().default(false),
  })
  .loose();

export type ItemFrontMatter = z.infer<typeof itemFrontMatterSchema>;

/** What the catalog keeps per work item. */
export interface ItemEntry {
  /** `<projectSlug>/<folder>`; stable id of the item. */
  readonly id: string;
  readonly projectSlug: string;
  /** Folder name under `items/`. */
  readonly folder: string;
  readonly dir: string;
  readonly file: string;
  readonly key: string | undefined;
  /** Front-matter `title`, or the folder name when the file is invalid. */
  readonly title: string;
  /** Raw `phase` as written; may name a phase that is not configured. */
  readonly phase: string | undefined;
  readonly archived: boolean;
  /** Parsed front-matter; undefined when invalid. */
  readonly item: ItemFrontMatter | undefined;
  /** Why the file could not be read; undefined when valid. */
  readonly warning: string | undefined;
}

export interface NewItemInput {
  readonly key?: string;
  readonly title: string;
  /** Phase name, normally `initialPhase(phases).name`. */
  readonly phase: string;
  readonly labels?: readonly string[];
  readonly branch?: string;
  readonly worktree?: string;
  /** Initial notes; default empty. */
  readonly body?: string;
}

export interface CreatedItem {
  readonly id: string;
  readonly projectSlug: string;
  readonly folder: string;
  readonly dir: string;
  readonly file: string;
}

/** Front-matter fields an update may set; `undefined` removes a field. */
export type ItemPatch = { readonly [K in keyof ItemFrontMatter]?: ItemFrontMatter[K] | undefined };

export function itemId(projectSlug: string, folder: string): string {
  return `${projectSlug}/${folder}`;
}

export function parseItemId(id: string): { projectSlug: string; folder: string } | undefined {
  const i = id.indexOf('/');
  return i > 0 && i < id.length - 1 ? { projectSlug: id.slice(0, i), folder: id.slice(i + 1) } : undefined;
}

export function itemsDir(root: string, projectSlug: string): string {
  return path.join(projectDir(root, projectSlug), ITEMS_DIR);
}

export function itemDir(root: string, projectSlug: string, folder: string): string {
  return path.join(itemsDir(root, projectSlug), folder);
}

/** Display label: `KEY title`, or the title alone. */
export function itemLabel(entry: Pick<ItemEntry, 'key' | 'title'>): string {
  return entry.key ? `${entry.key} ${entry.title}` : entry.title;
}

/** Sort order within a project: by key (numeric-aware), then title, then folder. */
export function compareItems(a: ItemEntry, b: ItemEntry): number {
  const opts = { sensitivity: 'base', numeric: true } as const;
  return itemLabel(a).localeCompare(itemLabel(b), undefined, opts) || a.folder.localeCompare(b.folder, undefined, opts);
}

// ---------------------------------------------------------------- reading

/** Parses the text of an `item.md`. Pure. */
export function parseItemFile(
  textIn: string,
): { item: ItemFrontMatter; warning?: undefined } | { item?: undefined; warning: string } {
  const { frontMatter } = splitFrontMatter(textIn);
  if (frontMatter === undefined) return { warning: 'no front-matter' };
  const doc = parseDocument(frontMatter);
  if (doc.errors.length) return { warning: `invalid YAML: ${firstLine(doc.errors[0])}` };
  const result = itemFrontMatterSchema.safeParse(doc.toJS() ?? {});
  if (!result.success) {
    return { warning: `invalid front-matter: ${z.prettifyError(result.error).replace(/\s*\n\s*/g, '; ')}` };
  }
  return { item: result.data };
}

/** Reads one `item.md`; undefined when the folder or file is gone. */
export async function readItemEntry(root: string, projectSlug: string, folder: string): Promise<ItemEntry | undefined> {
  const dir = itemDir(root, projectSlug, folder);
  const file = path.join(dir, ITEM_FILE);
  const base = { id: itemId(projectSlug, folder), projectSlug, folder, dir, file };
  let content: string;
  try {
    content = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return undefined;
    return invalid(base, `cannot read: ${firstLine(err)}`);
  }
  const parsed = parseItemFile(content);
  if (!parsed.item) return invalid(base, parsed.warning);
  const item = parsed.item;
  return {
    ...base,
    key: item.key?.trim() || undefined,
    title: item.title,
    phase: item.phase?.trim() || undefined,
    archived: item.archived,
    item,
    warning: undefined,
  };
}

/** Lists `items/*\/item.md` of one project. Folders without `item.md` are skipped; one bad file never hides others. */
export async function listItems(root: string, projectSlug: string): Promise<ItemEntry[]> {
  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(itemsDir(root, projectSlug), { withFileTypes: true });
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const entries = await Promise.all(
    dirents
      .filter((d) => d.isDirectory() && !isAtomicTempFile(d.name))
      .map((d) => readItemEntry(root, projectSlug, d.name)),
  );
  return entries.filter((e): e is ItemEntry => e !== undefined).sort(compareItems);
}

// ---------------------------------------------------------------- writing

/** The text of a new `item.md`. */
export function buildItemFile(input: NewItemInput, now: Date = new Date()): string {
  const ts = now.toISOString();
  const fm: Record<string, unknown> = {};
  const key = input.key?.trim();
  if (key) fm.key = key;
  fm.title = input.title.trim();
  fm.phase = input.phase;
  fm.phaseChangedAt = ts;
  fm.labels = [...(input.labels ?? [])];
  if (input.branch?.trim()) fm.branch = input.branch.trim();
  if (input.worktree?.trim()) fm.worktree = input.worktree.trim();
  fm.pinned = [];
  fm.created = ts;
  fm.updated = ts;
  fm.archived = false;
  return `---\n${stringifyYaml(fm, { lineWidth: 0 })}---\n${input.body ?? ''}`;
}

/**
 * Creates `projects/<slug>/items/<KEY-title>/` with `item.md`, `context/` and
 * `sessions/`. An existing folder of that name (any case, live or archived)
 * gets `-2`, `-3`, ….
 */
export async function createItem(
  root: string,
  projectSlug: string,
  input: NewItemInput,
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<CreatedItem> {
  deps.writeLock.assertWritable();
  const title = input.title.trim();
  if (!title) throw new VaultWriteError('The work item title is empty.');
  if (!input.phase.trim()) throw new VaultWriteError('The work item has no phase.');
  const base = itemFolderName(input.key, title);
  if (!base) throw new VaultWriteError(`"${title}" has no letters or digits to name a folder with.`);
  try {
    if (!(await fs.stat(projectDir(root, projectSlug))).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new VaultWriteError(`The project folder "${projectSlug}" does not exist.`);
  }

  const parent = itemsDir(root, projectSlug);
  await fs.mkdir(parent, { recursive: true });
  // S-15: an archived item keeps its folder name (and id), so don't reuse one.
  const archived = path.join(root, 'archive', 'projects', projectSlug, ITEMS_DIR);
  const taken = new Set([...(await fs.readdir(parent)), ...(await fs.readdir(archived).catch(() => [] as string[]))]);
  let folder: string;
  for (;;) {
    folder = uniqueName(base, taken);
    try {
      deps.writeLock.assertWritable();
      await fs.mkdir(path.join(parent, folder));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      taken.add(folder); // another window took it meanwhile
    }
  }
  const dir = path.join(parent, folder);
  const file = path.join(dir, ITEM_FILE);
  try {
    await fs.mkdir(path.join(dir, CONTEXT_DIR));
    await fs.mkdir(path.join(dir, SESSIONS_DIR));
    deps.writeLock.assertWritable();
    await atomicWrite(file, buildItemFile({ ...input, title }, now), deps.atomic);
  } catch (err) {
    // The folder is ours and new; don't leave a half-created item behind.
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  return { id: itemId(projectSlug, folder), projectSlug, folder, dir, file };
}

/**
 * Applies `patch` to the front-matter of `text` and returns the new file
 * text. Pure. The body, BOM, line endings, unknown keys and comments are
 * kept. Throws VaultWriteError for front-matter that is not valid YAML or
 * not a mapping, so a broken hand edit is never overwritten.
 */
export function patchItemText(textIn: string, patch: ItemPatch): string {
  return patchFrontMatter(textIn, patch, 'item.md');
}

/**
 * Read-modify-write of one `item.md`: sets the fields in `patch` plus
 * `updated`. No vault lock (single-file write, last write wins).
 */
export async function updateItem(
  file: string,
  patch: ItemPatch,
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<void> {
  deps.writeLock.assertWritable();
  let current: string;
  try {
    current = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) throw new VaultWriteError(`The work item file ${file} no longer exists.`);
    throw err;
  }
  const next = patchItemText(current, { ...patch, updated: now.toISOString() });
  deps.writeLock.assertWritable();
  await atomicWrite(file, next, deps.atomic);
}

/** Changes only `title` (and `updated`); the folder name stays. */
export function renameItem(file: string, title: string, deps: VaultWriteDeps, now: Date = new Date()): Promise<void> {
  const t = title.trim();
  if (!t) return Promise.reject(new VaultWriteError('The work item title is empty.'));
  return updateItem(file, { title: t }, deps, now);
}

/** Writes `phase` and `phaseChangedAt` (and `updated`). */
export function setItemPhase(file: string, phase: string, deps: VaultWriteDeps, now: Date = new Date()): Promise<void> {
  const p = phase.trim();
  if (!p) return Promise.reject(new VaultWriteError('The phase is empty.'));
  return updateItem(file, { phase: p, phaseChangedAt: now.toISOString() }, deps, now);
}

/**
 * Adds `pin` to the end of `pinned[]` (`on`) or removes it (S-13; pin format
 * in core/context/pins.ts). Reads the current list from the file, so a pin
 * written meanwhile by another window is kept. Pins are compared with
 * `same` (case/separator-insensitive on Windows). Returns false when nothing
 * changed. Refuses an `item.md` with invalid front-matter.
 */
export async function setItemPin(
  file: string,
  pin: string,
  on: boolean,
  same: (a: string, b: string) => boolean,
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<boolean> {
  deps.writeLock.assertWritable();
  let current: string;
  try {
    current = await fs.readFile(file, 'utf8');
  } catch (err) {
    if (isNotFound(err)) throw new VaultWriteError(`The work item file ${file} no longer exists.`);
    throw err;
  }
  const parsed = parseItemFile(current);
  if (!parsed.item) throw new VaultWriteError(`item.md has ${parsed.warning}; fix it before pinning files.`);
  const pins = parsed.item.pinned;
  const has = pins.some((p) => same(p, pin));
  if (has === on) return false;
  const next = on ? [...pins, pin] : pins.filter((p) => !same(p, pin));
  deps.writeLock.assertWritable();
  await atomicWrite(file, patchItemText(current, { pinned: next, updated: now.toISOString() }), deps.atomic);
  return true;
}

function invalid(base: Pick<ItemEntry, 'id' | 'projectSlug' | 'folder' | 'dir' | 'file'>, warning: string): ItemEntry {
  return { ...base, key: undefined, title: base.folder, phase: undefined, archived: false, item: undefined, warning };
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}
