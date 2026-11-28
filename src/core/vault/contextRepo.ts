// Context files of a work item (S-13): copies into `<item>/context/`. No
// vscode import.
//
// Two entry points, one write path (S-14 drag & drop reuses both):
// - `addContextFile(itemDir, sourcePath, deps)`: copy a file from disk
//   ("Add Files…", a drop from VS Code's Explorer);
// - `addContextBytes(itemDir, name, chunks, deps)`: write bytes that arrive
//   in chunks (a drop from the OS, sent from the webview).
//
// Every copy goes to a temp name in `context/` (`isAtomicTempFile`, so the
// watcher and listings skip it) and is then claimed under its final name
// with a hard link, which fails instead of overwriting when another window
// took the name meanwhile (then the next `-2`, `-3` name is tried); where
// hard links are not supported, a rename is used. A failed copy removes the
// temp file, so no partial file is ever listed. The write lock is checked
// before the copy and again before the claim.
//
// Names: the source's file name, made safe for Windows, macOS and Linux;
// a name already in `context/` (any case) gets `-2`, `-3`, … before the
// extension (`spec-2.pdf`). Files over LARGE_CONTEXT_FILE_BYTES are not
// refused here: the UI asks first, using `contextSourceSizes`.
//
// S-25: `listContextEntries` lists the files of `context/` (sub-folders
// too) for `#context` mentions.

import { constants as fsConstants, type Dirent, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { atomicTempPath, isAtomicTempFile } from './atomicWrite';
import { CONTEXT_DIR } from './itemRepo';
import { isWindowsReserved, uniqueName } from './slug';
import { VaultWriteError } from './vaultWriter';
import type { WriteLock } from './writeLock';

/** Files larger than this are copied only after the user confirms (50 MB). */
export const LARGE_CONTEXT_FILE_BYTES = 50 * 1024 * 1024;

/** Longest file name written into `context/`. */
const NAME_MAX = 120;

export interface ContextWriteDeps {
  readonly writeLock: Pick<WriteLock, 'assertWritable'>;
}

export interface AddedContextFile {
  /** File name inside `context/` (may have a `-2` suffix). */
  readonly name: string;
  readonly file: string;
}

export function contextDir(itemDir: string): string {
  return path.join(itemDir, CONTEXT_DIR);
}

export interface ContextEntry {
  /** Relative to `context/`, forward slashes. */
  readonly path: string;
  readonly size: number;
}

/**
 * The files in the item's `context/` folder and its sub-folders (at most
 * `max`, depth 6), sorted by path; [] when the folder is missing. Temp
 * files of a running copy are skipped.
 */
export async function listContextEntries(itemDir: string, max = 1000): Promise<ContextEntry[]> {
  const out: ContextEntry[] = [];
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= max || isAtomicTempFile(e.name)) continue;
      const abs = path.join(dir, e.name);
      const relPath = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < 6) await walk(abs, relPath, depth + 1);
      } else if (e.isFile()) {
        const size = await fs.stat(abs).then(
          (st) => st.size,
          () => undefined,
        );
        if (size !== undefined) out.push({ path: relPath, size });
      }
    }
  };
  await walk(contextDir(itemDir), '', 0);
  return out.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'base', numeric: true }));
}

/** Size and kind of each source path; `size` undefined when it is not a readable file. */
export async function contextSourceSizes(
  sources: readonly string[],
): Promise<{ path: string; size: number | undefined }[]> {
  return Promise.all(
    sources.map(async (p) => {
      try {
        const st = await fs.stat(p);
        return { path: p, size: st.isFile() ? st.size : undefined };
      } catch {
        return { path: p, size: undefined };
      }
    }),
  );
}

/**
 * A file name safe on Windows, macOS and Linux: the last path segment,
 * reserved characters and control characters replaced by `_`, no trailing
 * dot or space, reserved device names prefixed with `_`, at most NAME_MAX
 * characters (extension kept). '' when nothing usable is left.
 */
export function safeFileName(name: string): string {
  const last = name.split(/[\\/]/).pop() ?? '';
  let n = [...last]
    .map((c) => (c.charCodeAt(0) < 0x20 || '<>:"|?*'.includes(c) ? '_' : c))
    .join('')
    .replace(/[. ]+$/, '')
    .trim();
  if (!n || /^\.+$/.test(n)) return '';
  if (isWindowsReserved(n)) n = `_${n}`;
  if (n.length > NAME_MAX) {
    const { stem, ext } = splitExt(n);
    const e = ext.length < 20 ? ext : '';
    n = stem.slice(0, NAME_MAX - e.length) + e;
  }
  return n;
}

/** `name`, or `stem-2.ext`, `stem-3.ext`, … — the first not in `taken` (case-insensitive). */
export function uniqueFileName(name: string, taken: Iterable<string>): string {
  const { stem, ext } = splitExt(name);
  const extKey = ext.toLowerCase();
  const stems = [...taken].filter((t) => splitExt(t).ext.toLowerCase() === extKey).map((t) => splitExt(t).stem);
  return uniqueName(stem, stems, NAME_MAX - ext.length) + ext;
}

/** Copies `source` into the item's `context/` folder. */
export async function addContextFile(
  itemDir: string,
  source: string,
  deps: ContextWriteDeps,
  opts: { name?: string } = {},
): Promise<AddedContextFile> {
  const st = await fs.stat(source).catch(() => undefined);
  if (!st?.isFile()) throw new VaultWriteError(`${source} is not a file that can be copied.`);
  return writeContext(itemDir, opts.name ?? path.basename(source), deps, (tmp) =>
    fs.copyFile(source, tmp, fsConstants.COPYFILE_EXCL),
  );
}

/** Writes `chunks` (in order) as a new file in the item's `context/` folder. */
export function addContextBytes(
  itemDir: string,
  name: string,
  chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  deps: ContextWriteDeps,
): Promise<AddedContextFile> {
  return writeContext(itemDir, name, deps, async (tmp) => {
    const handle = await fs.open(tmp, 'wx');
    try {
      for await (const chunk of chunks) {
        deps.writeLock.assertWritable();
        await handle.write(chunk);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
}

async function writeContext(
  itemDir: string,
  rawName: string,
  deps: ContextWriteDeps,
  fill: (tmp: string) => Promise<void>,
): Promise<AddedContextFile> {
  deps.writeLock.assertWritable();
  const name = safeFileName(rawName);
  if (!name) throw new VaultWriteError(`"${rawName}" cannot be used as a file name.`);
  try {
    if (!(await fs.stat(itemDir)).isDirectory()) throw new Error('not a folder');
  } catch {
    throw new VaultWriteError(`The work item folder ${itemDir} does not exist.`);
  }
  const dir = contextDir(itemDir);
  await fs.mkdir(dir, { recursive: true });
  const tmp = atomicTempPath(path.join(dir, name));
  try {
    await fill(tmp);
    const taken = new Set((await fs.readdir(dir)).filter((n) => !isAtomicTempFile(n)));
    for (;;) {
      const final = uniqueFileName(name, taken);
      const file = path.join(dir, final);
      deps.writeLock.assertWritable();
      if (await claim(tmp, file)) return { name: final, file };
      taken.add(final); // another window took it meanwhile
    }
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
  }
}

/** Gives `tmp` the name `file` without overwriting; false when `file` exists. */
async function claim(tmp: string, file: string): Promise<boolean> {
  try {
    await fs.link(tmp, file);
    return true; // tmp is removed by the caller
  } catch (err) {
    if (code(err) === 'EEXIST') return false;
  }
  // No hard links here (FAT, some network shares): check, then rename.
  if (await exists(file)) return false;
  await fs.rename(tmp, file);
  return true;
}

function splitExt(name: string): { stem: string; ext: string } {
  const ext = path.extname(name);
  return ext && ext !== name ? { stem: name.slice(0, -ext.length), ext } : { stem: name, ext: '' };
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function code(err: unknown): string {
  return String((err as NodeJS.ErrnoException | undefined)?.code ?? '');
}
