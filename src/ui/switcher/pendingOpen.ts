// Pending open across a window reload or into a new window (S-30). No
// vscode import, so it is unit-tested directly.
//
// Before the quick switcher opens a folder, it leaves a note in
// `<globalStorage>/runtime/pending-open/<hash>.json` (hash of the folder's
// pathKey): target folder, work item id, the session file to open and an
// expiry (~2 min). On activation, the window whose workspace folder matches
// takes the note (reads and deletes it) and opens the session and item.
// An expired note is deleted unread; a newer note for the same folder
// replaces the older one. Not vault data: never written to the vault.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { z } from 'zod';
import { atomicWrite } from '../../core/vault/atomicWrite';
import { pathKey } from '../../core/vault/sessionRepo';

export const PENDING_OPEN_DIR = 'pending-open';
export const PENDING_OPEN_TTL_MS = 2 * 60_000;

export interface PendingOpen {
  readonly folder: string;
  readonly itemId: string;
  /** Session file to open; undefined = the item has no session yet. */
  readonly sessionFile?: string;
  /** Epoch ms after which the note is ignored. */
  readonly expires: number;
}

const schema = z.object({
  folder: z.string(),
  itemId: z.string(),
  sessionFile: z.string().optional(),
  expires: z.number(),
});

/** `<runtimeDir>/pending-open/<hash>.json` for `folder`. */
export function pendingOpenFile(runtimeDir: string, folder: string): string {
  const hash = createHash('sha1').update(pathKey(folder)).digest('hex').slice(0, 16);
  return path.join(runtimeDir, PENDING_OPEN_DIR, `${hash}.json`);
}

export async function writePendingOpen(
  runtimeDir: string,
  note: Omit<PendingOpen, 'expires'>,
  now: number = Date.now(),
): Promise<void> {
  const file = pendingOpenFile(runtimeDir, note.folder);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const data: PendingOpen = { ...note, expires: now + PENDING_OPEN_TTL_MS };
  await atomicWrite(file, JSON.stringify(data));
}

/**
 * Takes the note for the first of `folders` that has a valid, unexpired one.
 * Every note found for these folders is deleted, used or not.
 */
export async function takePendingOpen(
  runtimeDir: string,
  folders: readonly string[],
  now: number = Date.now(),
): Promise<PendingOpen | undefined> {
  let found: PendingOpen | undefined;
  for (const folder of folders) {
    const file = pendingOpenFile(runtimeDir, folder);
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    // Delete first: whoever deletes it owns it (two windows on one folder).
    try {
      await fs.rm(file);
    } catch {
      continue;
    }
    const parsed = schema.safeParse(safeJson(raw));
    if (found || !parsed.success || parsed.data.expires < now) continue;
    if (pathKey(parsed.data.folder) !== pathKey(folder)) continue;
    found = parsed.data;
  }
  return found;
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}
