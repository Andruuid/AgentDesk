// Best-effort update of many `item.md` files (S-08). No vscode import.
//
// Not transactional: each file is its own read-modify-write (atomicWrite,
// no vault lock, last write wins). A failure on one file (locked by an
// editor, invalid front-matter, gone) never stops the others; failures are
// collected so the caller can name them. `patchFor` sees the file's current
// front-matter and returns undefined when nothing needs to change, so a
// rerun after a partial failure only touches what is left (idempotent).

import { promises as fs } from 'node:fs';
import { atomicWrite } from './atomicWrite';
import { parseItemFile, patchItemText, type ItemFrontMatter, type ItemPatch } from './itemRepo';
import type { VaultWriteDeps } from './vaultWriter';

export interface BulkTarget {
  /** Item id `<slug>/<folder>`, used to name failures. */
  readonly id: string;
  /** Absolute path of the `item.md`. */
  readonly file: string;
}

export interface BulkFailure extends BulkTarget {
  readonly error: string;
}

export interface BulkResult {
  /** Ids written. */
  readonly updated: readonly string[];
  /** Ids that needed no change (already done, or the file is gone). */
  readonly unchanged: readonly string[];
  readonly failed: readonly BulkFailure[];
}

/** Files handled at once; keeps a large rename from opening hundreds of handles. */
const CONCURRENCY = 8;

export async function bulkUpdateItems(
  targets: readonly BulkTarget[],
  patchFor: (current: ItemFrontMatter) => ItemPatch | undefined,
  deps: VaultWriteDeps,
  now: Date = new Date(),
): Promise<BulkResult> {
  deps.writeLock.assertWritable();
  const updated: string[] = [];
  const unchanged: string[] = [];
  const failed: BulkFailure[] = [];
  const ts = now.toISOString();

  const one = async (t: BulkTarget): Promise<void> => {
    try {
      let text: string;
      try {
        text = await fs.readFile(t.file, 'utf8');
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return void unchanged.push(t.id);
        throw err;
      }
      const parsed = parseItemFile(text);
      if (!parsed.item) throw new Error(parsed.warning);
      const patch = patchFor(parsed.item);
      if (!patch) return void unchanged.push(t.id);
      const next = patchItemText(text, { ...patch, updated: ts });
      deps.writeLock.assertWritable();
      await atomicWrite(t.file, next, deps.atomic);
      updated.push(t.id);
    } catch (err) {
      failed.push({ ...t, error: err instanceof Error ? err.message : String(err) });
    }
  };

  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    await Promise.all(targets.slice(i, i + CONCURRENCY).map(one));
  }
  return { updated, unchanged, failed };
}
