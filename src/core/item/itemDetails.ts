// Work item detail panel data (S-12). No vscode import.
//
// Two parts, so the panel can refresh each on its own trigger:
// - `readItemFiles` reads only this item's folder: the `item.md` body (the
//   one full-file read the panel does), the `context/` listing (name, size)
//   and `handoff.md` if present. Called when the panel opens and when one
//   of those files changes.
// - `buildItemView` is pure: it joins those files with catalog data
//   (front-matter, project, labels, sessions, live status) into the
//   protocol's ItemView. Called on every catalog / live-status change
//   without touching the disk.
//
// S-13 adds pins: `buildItemView` flags context files that are pinned and
// lists `pinned[]` with the missing ones the caller found (`missingPins`).
// S-26 extends this (handoff sections, files touched across sessions).

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { ItemContextFile, ItemSession, ItemView } from '../../shared/protocol/item';
import { contextPin, pinKey, pinLabel } from '../context/pins';
import { paletteHex, type ColorTheme } from '../model/projectColors';
import type { LiveStatus } from '../session/liveStatus';
import { isAtomicTempFile } from '../vault/atomicWrite';
import { splitFrontMatter } from '../vault/frontMatter';
import { CONTEXT_DIR, type ItemEntry } from '../vault/itemRepo';
import { labelColor } from '../vault/labelRepo';
import type { SessionEntry } from '../vault/sessionRepo';
import type { Label } from '../vault/vaultConfig';
import type { ProjectEntry } from '../vault/vaultReader';

export const HANDOFF_FILE = 'handoff.md';

export interface ItemFiles {
  /** Body of `item.md` after the front-matter, as written (CRLF kept). */
  readonly notes: string;
  /** Files directly inside `context/`, sorted by name; empty when the folder is missing. */
  readonly contextFiles: readonly ItemContextFile[];
  /** `handoff.md` text; undefined when there is none. */
  readonly handoff: string | undefined;
  /** Read problems (not "missing"), for the log. */
  readonly warnings: readonly string[];
}

/** Reads the files of one work item folder. Never throws; missing files are empty. */
export async function readItemFiles(item: Pick<ItemEntry, 'dir' | 'file'>): Promise<ItemFiles> {
  const warnings: string[] = [];
  const read = async (file: string): Promise<string | undefined> => {
    try {
      return await fs.readFile(file, 'utf8');
    } catch (err) {
      if (!isNotFound(err)) warnings.push(`cannot read ${file}: ${message(err)}`);
      return undefined;
    }
  };
  const [itemText, handoff, contextFiles] = await Promise.all([
    read(item.file),
    read(path.join(item.dir, HANDOFF_FILE)),
    listContextFiles(path.join(item.dir, CONTEXT_DIR), warnings),
  ]);
  return {
    notes: itemText === undefined ? '' : splitFrontMatter(itemText).body,
    contextFiles,
    handoff,
    warnings,
  };
}

async function listContextFiles(dir: string, warnings: string[]): Promise<ItemContextFile[]> {
  let names: string[];
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    names = dirents.filter((d) => d.isFile() && !isAtomicTempFile(d.name)).map((d) => d.name);
  } catch (err) {
    if (!isNotFound(err)) warnings.push(`cannot list ${dir}: ${message(err)}`);
    return [];
  }
  const files = await Promise.all(
    names.map(async (name): Promise<ItemContextFile | undefined> => {
      try {
        return { name, size: (await fs.stat(path.join(dir, name))).size };
      } catch {
        return undefined; // removed meanwhile
      }
    }),
  );
  return files
    .filter((f): f is ItemContextFile => f !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
}

export interface ItemViewInput {
  readonly item: ItemEntry;
  readonly project: ProjectEntry | undefined;
  readonly labels: readonly Label[];
  /** `catalog.sessionsOfItem(item.id)`, newest first. */
  readonly sessions: readonly SessionEntry[];
  readonly statusOf?: (sessionId: string) => LiveStatus | undefined;
  readonly files: ItemFiles;
  readonly theme: ColorTheme;
  /** Pins that do not resolve to a file (core/context/pins.ts `missingPins`), S-13. */
  readonly missingPins?: ReadonlySet<string>;
}

/** The panel's view of one item. Pure. */
export function buildItemView(input: ItemViewInput): ItemView {
  const { item, project, theme, files } = input;
  const fm = item.item;
  const statusOf = input.statusOf ?? (() => undefined);
  const pinned = fm?.pinned ?? [];
  const pinKeys = new Set(pinned.map((p) => pinKey(p)));
  const sessions: ItemSession[] = input.sessions
    .filter((s) => !s.archived)
    .map((s) => ({
      file: s.file,
      title: s.title,
      ...optional('provider', s.provider),
      ...optional('model', s.model),
      status: s.status,
      updated: s.updated,
      ...optional('live', statusOf(s.id)),
    }));
  return {
    id: item.id,
    projectName: project?.name ?? item.projectSlug,
    ...optional('color', paletteHex(project?.project?.color, theme)),
    ...optional('key', item.key),
    title: item.title,
    ...optional('phase', item.phase),
    labels: (fm?.labels ?? []).map((name) => ({
      name,
      ...optional('color', paletteHex(labelColor(input.labels, name), theme)),
    })),
    archived: item.archived,
    ...optional('warning', item.warning),
    notes: files.notes,
    ...optional('branch', fm?.branch?.trim() || undefined),
    ...optional('worktree', fm?.worktree?.trim() || undefined),
    contextFiles: files.contextFiles.map((f) => ({ ...f, pinned: pinKeys.has(pinKey(contextPin(f.name))) })),
    pins: pinned.map((pin) => ({ pin, label: pinLabel(pin), missing: input.missingPins?.has(pin) ?? false })),
    sessions,
    ...optional('handoff', files.handoff),
  };
}

/**
 * True when a changed path (watcher event) belongs to what `readItemFiles`
 * reads for the item in `itemDir`: `item.md`, `handoff.md`, `context/` or a
 * file directly in it. Compared case/separator-insensitively on Windows.
 */
export function affectsItemFiles(
  itemDir: string,
  changed: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const norm = (p: string): string => {
    const n = path.normalize(p).replace(/[\\/]+$/, '');
    return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
  };
  const rel = path.relative(norm(itemDir), norm(changed));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(/[\\/]+/);
  const first = parts[0]!;
  if (parts.length === 1) return first === 'item.md' || first === HANDOFF_FILE || first === CONTEXT_DIR;
  return parts.length === 2 && first === CONTEXT_DIR && !isAtomicTempFile(parts[1]!);
}

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]: V });
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function message(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).split('\n')[0]!;
}
