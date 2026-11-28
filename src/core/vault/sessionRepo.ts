// Session files in the vault (S-19). No vscode import. Format: see
// core/session/sessionFile.ts.
//
// Locations: `projects/<p>/items/<item>/sessions/*.md` and
// `inbox/sessions/*.md`. The catalog reads only the first few KB of each
// file (front-matter, performance rule 3); the full file is read only for an
// open session (`readSession`).
//
// Writes go through `SessionFileWriter`: `writeLock.assertWritable()` +
// atomicWrite, one serial queue per session, the file named from `created`
// + title and renamed when the title changes. Moving a session to another
// item is a file move under the cross-window vault lock.
//
// Consumers (detail panel S-12, search S-31): use `listSessionFiles` /
// `readSessionEntry` for metadata and `readSession` for the full transcript.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sessionFileBase } from '../session/autoTitle';
import {
  parseSessionFile,
  parseSessionHead,
  serializeSessionFile,
  type ParsedSessionFile,
  type SessionDocument,
} from '../session/sessionFile';
import { atomicWrite, isAtomicTempFile } from './atomicWrite';
import { ITEMS_DIR, SESSIONS_DIR, itemId } from './itemRepo';
import { uniqueName } from './slug';
import { VaultWriteError, type VaultWriteDeps } from './vaultWriter';

export const INBOX_DIR = 'inbox';
/** Bytes the catalog reads per session file; read again with the larger size if the front-matter is longer. */
export const SESSION_HEAD_BYTES = 8 * 1024;
const SESSION_HEAD_MAX_BYTES = 256 * 1024;
/** Max concurrent file reads while the catalog loads. */
export const READ_CONCURRENCY = 32;
const NAME_MAX = 80;

/** Where a session lives: an item's `sessions/` or the Inbox. */
export interface SessionLocation {
  /** The `sessions/` folder. */
  readonly dir: string;
  /** Item id `<projectSlug>/<folder>`; undefined for the Inbox. */
  readonly itemId: string | undefined;
}

/** What the catalog keeps per session file (front-matter only). */
export interface SessionEntry {
  readonly file: string;
  readonly dir: string;
  /** From the folder the file is in (not from front-matter, which may be stale). */
  readonly itemId: string | undefined;
  /** Front-matter `id`, or the file path when the file is invalid. */
  readonly id: string;
  readonly title: string;
  readonly titleSource: 'auto' | 'manual';
  readonly provider: string | undefined;
  readonly model: string | undefined;
  /** S-37: front-matter `billing` as recorded (absent in older files: `sessionBilling` infers it). */
  readonly billing?: string;
  /** S-42: front-matter `kind` (`external` = stub of a session in another agent; see `sessionKind`). */
  readonly kind?: string;
  /** S-42: the external agent holding the transcript, and a note on where it lives. */
  readonly externalAgent?: string;
  readonly externalNote?: string;
  readonly status: string;
  readonly created: string;
  readonly updated: string;
  readonly archived: boolean;
  readonly summary: string | undefined;
  readonly filesTouched: readonly string[];
  /** Why the front-matter could not be read; undefined when valid. */
  readonly warning: string | undefined;
}

export function inboxSessionsDir(root: string): string {
  return path.join(root, INBOX_DIR, SESSIONS_DIR);
}

export function itemSessionsDir(itemDirPath: string): string {
  return path.join(itemDirPath, SESSIONS_DIR);
}

/** Comparable form of a path: normalized, lower-case on Windows and macOS. */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  const n = path.normalize(p).replace(/[\\/]+$/, '');
  return platform === 'win32' || platform === 'darwin' ? n.toLowerCase() : n;
}

/** The location of a `sessions/` folder or a file in one, relative to the vault root; undefined elsewhere. */
export function sessionLocationOf(root: string, p: string): SessionLocation | undefined {
  const rel = path.relative(root, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const parts = rel.split(/[\\/]+/);
  if (parts[0] === INBOX_DIR && parts[1] === SESSIONS_DIR && parts.length <= 3) {
    return { dir: path.join(root, INBOX_DIR, SESSIONS_DIR), itemId: undefined };
  }
  if (parts[0] === 'projects' && parts[2] === ITEMS_DIR && parts[4] === SESSIONS_DIR && parts.length <= 6) {
    return { dir: path.join(root, ...parts.slice(0, 5)), itemId: itemId(parts[1]!, parts[3]!) };
  }
  return undefined;
}

/** Newest first (by `created`, then file name). */
export function compareSessions(a: SessionEntry, b: SessionEntry): number {
  return b.created.localeCompare(a.created) || path.basename(b.file).localeCompare(path.basename(a.file));
}

export function isSessionFileName(name: string): boolean {
  return name.toLowerCase().endsWith('.md') && !isAtomicTempFile(name) && !name.startsWith('.');
}

// ---------------------------------------------------------------- reading

/** `*.md` files of one `sessions/` folder; [] when it doesn't exist. Reads the folder listing only. */
export async function listSessionFiles(dir: string): Promise<string[]> {
  try {
    const dirents = await fs.readdir(dir, { withFileTypes: true });
    return dirents.filter((d) => d.isFile() && isSessionFileName(d.name)).map((d) => path.join(dir, d.name));
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
}

/** Reads the front-matter of one session file (first few KB only); undefined when it is gone. */
export async function readSessionEntry(file: string, itemIdOf: string | undefined): Promise<SessionEntry | undefined> {
  let head: string;
  try {
    head = await readHead(file);
  } catch (err) {
    if (isNotFound(err)) return undefined;
    return invalidEntry(file, itemIdOf, `cannot read: ${firstLine(err)}`);
  }
  const parsed = parseSessionHead(head);
  if (!parsed.meta) return invalidEntry(file, itemIdOf, parsed.warning ?? 'invalid front-matter');
  const m = parsed.meta;
  return {
    file,
    dir: path.dirname(file),
    itemId: itemIdOf,
    id: m.id,
    title: m.title,
    titleSource: m.titleSource,
    provider: m.provider,
    model: m.model,
    ...(m.billing ? { billing: m.billing } : {}),
    ...(m.kind ? { kind: m.kind } : {}),
    ...(m.externalAgent ? { externalAgent: m.externalAgent } : {}),
    ...(m.externalNote ? { externalNote: m.externalNote } : {}),
    status: m.status,
    created: m.created,
    updated: m.updated,
    archived: m.archived,
    summary: m.summary,
    filesTouched: m.filesTouched,
    warning: undefined,
  };
}

/** All sessions of one folder, newest first. One bad file never hides the others. */
export async function listSessions(location: SessionLocation): Promise<SessionEntry[]> {
  const files = await listSessionFiles(location.dir);
  const entries = await mapLimit(files, READ_CONCURRENCY, (f) => readSessionEntry(f, location.itemId));
  return entries.filter((e): e is SessionEntry => e !== undefined).sort(compareSessions);
}

/** The whole transcript of an open session. Never throws for format problems (see `problems`). */
export async function readSession(file: string): Promise<ParsedSessionFile> {
  return parseSessionFile(await fs.readFile(file, 'utf8'));
}

async function readHead(file: string): Promise<string> {
  const handle = await fs.open(file, 'r');
  try {
    for (let size = SESSION_HEAD_BYTES; ; size *= 4) {
      const buf = Buffer.alloc(size);
      const { bytesRead } = await handle.read(buf, 0, size, 0);
      const text = buf.subarray(0, bytesRead).toString('utf8');
      // Done when the whole file was read or the closing fence is in the chunk.
      if (bytesRead < size || size >= SESSION_HEAD_MAX_BYTES || /\n(?:---|\.\.\.)[ \t]*\r?\n/.test(text)) return text;
    }
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------- writing

export interface SavedFile {
  readonly file: string;
  /** The previous path when the save renamed or moved the file. */
  readonly previous?: string;
}

/**
 * Writes one session's file. All calls run on one serial queue, so a save
 * and a move never interleave. The first `save` picks the file name.
 */
export class SessionFileWriter {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private dirPath: string,
    private readonly deps: VaultWriteDeps,
    private filePath?: string,
  ) {}

  /** Current file; undefined until the first save. */
  get file(): string | undefined {
    return this.filePath;
  }

  get dir(): string {
    return this.dirPath;
  }

  /** Writes the document; renames the file first when the title changed its name. */
  save(doc: SessionDocument): Promise<SavedFile> {
    const text = serializeSessionFile(doc);
    const base = sessionFileBase(new Date(doc.meta.created), doc.meta.title);
    return this.enqueue(async () => {
      this.deps.writeLock.assertWritable();
      await fs.mkdir(this.dirPath, { recursive: true });
      let previous: string | undefined;
      if (!this.filePath) {
        this.filePath = await claimName(this.dirPath, base);
      } else if (!matchesBase(this.filePath, base)) {
        const target = await freeName(this.dirPath, base, this.filePath);
        this.deps.writeLock.assertWritable();
        await fs.rename(this.filePath, target);
        previous = this.filePath;
        this.filePath = target;
      }
      this.deps.writeLock.assertWritable();
      await atomicWrite(this.filePath, text, this.deps.atomic);
      return previous ? { file: this.filePath, previous } : { file: this.filePath };
    });
  }

  /**
   * Moves the file to another `sessions/` folder (under the vault lock),
   * then writes `doc` there. Before the first save it only changes the
   * folder the first save will use.
   */
  moveTo(dir: string, doc: SessionDocument): Promise<SavedFile> {
    return this.enqueue(async () => {
      this.deps.writeLock.assertWritable();
      if (!this.filePath) {
        this.dirPath = dir;
        return { file: '' };
      }
      if (pathKey(dir) === pathKey(this.dirPath)) return { file: this.filePath };
      const from = this.filePath;
      const name = path.basename(from, path.extname(from));
      const target = await this.deps.vaultLock.withLock(async () => {
        this.deps.writeLock.assertWritable();
        await fs.mkdir(dir, { recursive: true });
        const to = await freeName(dir, name);
        try {
          await fs.rename(from, to);
        } catch (err) {
          if (isNotFound(err)) throw new VaultWriteError(`The session file ${from} no longer exists.`);
          throw err;
        }
        return to;
      });
      this.dirPath = dir;
      this.filePath = target;
      this.deps.writeLock.assertWritable();
      await atomicWrite(target, serializeSessionFile(doc), this.deps.atomic);
      return { file: target, previous: from };
    });
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** True if `file` is `<base>.md` or `<base>-<n>.md` (a collision suffix). */
function matchesBase(file: string, base: string): boolean {
  const name = path.basename(file, path.extname(file)).toLowerCase();
  const b = base.toLowerCase();
  return name === b || (name.startsWith(`${b}-`) && /^\d+$/.test(name.slice(b.length + 1)));
}

/** A free `<base>[-n].md` path in `dir`, ignoring `self`. Case-insensitive. */
async function freeName(dir: string, base: string, self?: string): Promise<string> {
  const taken = (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((n) => !self || pathKey(path.join(dir, n)) !== pathKey(self))
    .map((n) => n.replace(/\.md$/i, ''));
  return path.join(dir, `${uniqueName(base, taken, NAME_MAX)}.md`);
}

/** Like freeName, but claims the name with an exclusive create so two windows never share a file. */
async function claimName(dir: string, base: string): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const file = await freeName(dir, base);
    try {
      await (await fs.open(file, 'wx')).close();
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new VaultWriteError(`Could not find a free session file name in ${dir}.`);
}

// ---------------------------------------------------------------- helpers

/** Maps with at most `limit` promises in flight. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function invalidEntry(file: string, itemIdOf: string | undefined, warning: string): SessionEntry {
  return {
    file,
    dir: path.dirname(file),
    itemId: itemIdOf,
    id: file,
    title: path.basename(file, path.extname(file)),
    titleSource: 'auto',
    provider: undefined,
    model: undefined,
    status: 'idle',
    created: '',
    updated: '',
    archived: false,
    summary: undefined,
    filesTouched: [],
    warning,
  };
}

function isNotFound(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function firstLine(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.split(/\r?\n/, 1)[0] ?? msg;
}
