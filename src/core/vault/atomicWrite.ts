// Atomic file write: temp file in the same folder, flush to disk, rename over
// the target. No vscode import.
//
// The temp file is named `.<name>.agentdesk-tmp-<rand>` so the vault watcher
// (S-04) can ignore it with `isAtomicTempFile`. On Windows, `rename` fails
// with EPERM/EBUSY/EACCES while another process (indexer, antivirus, editor)
// has the target open; it is retried with backoff. If the write fails at any
// step, the old content of the target is untouched and the temp file removed.

import { randomBytes } from 'node:crypto';
import { promises as nodeFs } from 'node:fs';
import * as path from 'node:path';

/** The file operations atomicWrite needs. Injectable for tests. */
export interface AtomicFs {
  /** Creates `file` exclusively, writes `data` and flushes it to disk before resolving. */
  writeNew(file: string, data: string | Uint8Array): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Removes `file`; must not throw when it is already gone. */
  remove(file: string): Promise<void>;
}

export const nodeAtomicFs: AtomicFs = {
  async writeNew(file, data) {
    const handle = await nodeFs.open(file, 'wx');
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename: (from, to) => nodeFs.rename(from, to),
  remove: (file) => nodeFs.rm(file, { force: true }),
};

export interface AtomicWriteOptions {
  readonly fs?: AtomicFs;
  /** Delays between rename attempts in ms. Default 6 retries, ~1.5 s in total. */
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_RETRY_DELAYS = [20, 50, 100, 200, 400, 800];
const RETRYABLE = new Set(['EPERM', 'EBUSY', 'EACCES']);
const TEMP_MARKER = '.agentdesk-tmp-';

/** Temp file name for `target`; same folder so the rename never crosses volumes. */
export function atomicTempPath(target: string, rand: string = randomBytes(6).toString('hex')): string {
  return path.join(path.dirname(target), `.${path.basename(target)}${TEMP_MARKER}${rand}`);
}

/** True for temp files written by atomicWrite. The vault watcher (S-04) and readers skip them. */
export function isAtomicTempFile(file: string): boolean {
  const base = path.basename(file);
  return base.startsWith('.') && base.includes(TEMP_MARKER);
}

/** Writes `data` to `target` atomically. The parent folder must exist. */
export async function atomicWrite(
  target: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const fs = options.fs ?? nodeAtomicFs;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  const sleep = options.sleep ?? defaultSleep;
  const tmp = atomicTempPath(target);
  try {
    await fs.writeNew(tmp, data);
    await renameWithRetry(tmp, target, { fs, retryDelaysMs: delays, sleep });
  } catch (err) {
    await fs.remove(tmp).catch(() => undefined);
    throw err;
  }
}

/**
 * `rename` retried with backoff while it fails with EPERM/EBUSY/EACCES (a
 * Windows handle held by an indexer, antivirus or editor). S-15 uses it for
 * archive folder moves. Throws the last error when the retries run out.
 */
export async function renameWithRetry(
  from: string,
  to: string,
  options: Pick<AtomicWriteOptions, 'fs' | 'retryDelaysMs' | 'sleep'> = {},
): Promise<void> {
  const fs = options.fs ?? nodeAtomicFs;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS;
  const sleep = options.sleep ?? defaultSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to);
      return;
    } catch (err) {
      const delay = delays[attempt];
      if (delay === undefined || !isRetryableFsError(err)) throw err;
      await sleep(delay);
    }
  }
}

/** True for the error codes a Windows handle held by another process produces. */
export function isRetryableFsError(err: unknown): boolean {
  return RETRYABLE.has(errorCode(err));
}

function errorCode(err: unknown): string {
  return String((err as NodeJS.ErrnoException | undefined)?.code ?? '');
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
