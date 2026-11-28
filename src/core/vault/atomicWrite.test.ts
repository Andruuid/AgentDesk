import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicTempPath, atomicWrite, isAtomicTempFile, nodeAtomicFs, type AtomicFs } from './atomicWrite';

let dir: string;
let target: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-atomic-'));
  target = path.join(dir, 'project.md');
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

/** Real fs, but `rename` fails with the given codes first (then succeeds, or keeps failing). */
function failingRename(codes: string[], forever?: string): AtomicFs {
  return {
    ...nodeAtomicFs,
    rename: async (from, to) => {
      const code = codes.shift() ?? forever;
      if (code) throw errno(code);
      await nodeAtomicFs.rename(from, to);
    },
  };
}

const noSleep = async (): Promise<void> => undefined;

describe('atomicWrite', () => {
  it('creates and replaces the file and leaves no temp file', async () => {
    await atomicWrite(target, 'one');
    await atomicWrite(target, 'two');
    expect(await fs.readFile(target, 'utf8')).toBe('two');
    expect(await fs.readdir(dir)).toEqual(['project.md']);
  });

  it('keeps the old content and removes the temp file when rename fails', async () => {
    await fs.writeFile(target, 'old');
    await expect(atomicWrite(target, 'new', { fs: failingRename(['ENOSPC']), sleep: noSleep })).rejects.toThrow(
      /ENOSPC/,
    );
    expect(await fs.readFile(target, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['project.md']);
  });

  it('retries EPERM/EBUSY/EACCES with backoff, then succeeds', async () => {
    await fs.writeFile(target, 'old');
    const sleeps: number[] = [];
    await atomicWrite(target, 'new', {
      fs: failingRename(['EPERM', 'EBUSY', 'EACCES']),
      sleep: async (ms) => void sleeps.push(ms),
    });
    expect(sleeps).toEqual([20, 50, 100]);
    expect(await fs.readFile(target, 'utf8')).toBe('new');
    expect(await fs.readdir(dir)).toEqual(['project.md']);
  });

  it('gives up after the last retry with the old content intact', async () => {
    await fs.writeFile(target, 'old');
    const sleeps: number[] = [];
    await expect(
      atomicWrite(target, 'new', {
        fs: failingRename([], 'EBUSY'),
        retryDelaysMs: [1, 2],
        sleep: async (ms) => void sleeps.push(ms),
      }),
    ).rejects.toThrow(/EBUSY/);
    expect(sleeps).toEqual([1, 2]);
    expect(await fs.readFile(target, 'utf8')).toBe('old');
    expect(await fs.readdir(dir)).toEqual(['project.md']);
  });

  it('names temp files so the watcher can skip them', () => {
    const tmp = atomicTempPath(target, 'abc');
    expect(path.basename(tmp)).toBe('.project.md.agentdesk-tmp-abc');
    expect(path.dirname(tmp)).toBe(dir);
    expect(isAtomicTempFile(tmp)).toBe(true);
    expect(isAtomicTempFile(target)).toBe(false);
  });
});
