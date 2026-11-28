import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeAtomicFs, type AtomicFs } from './atomicWrite';
import { bulkUpdateItems } from './bulkItemUpdate';
import { SharedLock } from './sharedLock';
import type { VaultWriteDeps } from './vaultWriter';
import { WriteLock } from './writeLock';

let tmp: string;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-bulk-'));
});

afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

function deps(atomicFs?: AtomicFs): VaultWriteDeps {
  const writeLock = new WriteLock();
  writeLock.unlock();
  return {
    writeLock,
    vaultLock: new SharedLock(path.join(tmp, 'vault.lock'), { pollMs: 2 }),
    atomic: atomicFs ? { fs: atomicFs, retryDelaysMs: [] } : undefined,
  };
}

async function item(
  name: string,
  labels: string[],
  body = '\r\nNotes  \r\nkeep me\r\n',
): Promise<{ id: string; file: string }> {
  const dir = path.join(tmp, name);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'item.md');
  await fs.writeFile(file, `---\r\ntitle: ${name}\r\nlabels: [${labels.join(', ')}]\r\n---${body}`);
  return { id: `p/${name}`, file };
}

const T = new Date('2026-11-28T10:00:00.000Z');

describe('bulkUpdateItems', () => {
  it('patches only files that need it and keeps bodies byte-for-byte', async () => {
    const a = await item('a', ['x']);
    const b = await item('b', ['y']);
    const r = await bulkUpdateItems(
      [a, b],
      (fm) => (fm.labels.includes('x') ? { labels: ['z'] } : undefined),
      deps(),
      T,
    );
    expect(r).toEqual({ updated: ['p/a'], unchanged: ['p/b'], failed: [] });
    const text = await fs.readFile(a.file, 'utf8');
    expect(text).toContain('labels:\r\n  - z\r\n');
    expect(text).toContain(`updated: ${T.toISOString()}`);
    expect(text.endsWith('---\r\nNotes  \r\nkeep me\r\n')).toBe(true);
  });

  it('collects failures, updates the rest, and a rerun completes it', async () => {
    const targets = [await item('a', ['x']), await item('b', ['x']), await item('c', ['x'])];
    const locked: AtomicFs = {
      ...nodeAtomicFs,
      rename: async (from, to) => {
        if (to === targets[1]!.file)
          throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
        return nodeAtomicFs.rename(from, to);
      },
    };
    const patch = (fm: { labels: string[] }) => (fm.labels.includes('x') ? { labels: ['z'] } : undefined);
    const first = await bulkUpdateItems(targets, patch, deps(locked), T);
    expect(first.updated).toEqual(expect.arrayContaining(['p/a', 'p/c']));
    expect(first.failed).toEqual([expect.objectContaining({ id: 'p/b', file: targets[1]!.file })]);
    expect(first.failed[0]!.error).toMatch(/EBUSY/);
    expect(await fs.readFile(targets[1]!.file, 'utf8')).toContain('labels: [x]');

    const rerun = await bulkUpdateItems(targets, patch, deps(), T);
    expect(rerun).toEqual({ updated: ['p/b'], unchanged: expect.arrayContaining(['p/a', 'p/c']), failed: [] });
  });

  it('names an invalid file as a failure and treats a missing one as unchanged', async () => {
    const bad = path.join(tmp, 'bad', 'item.md');
    await fs.mkdir(path.dirname(bad));
    await fs.writeFile(bad, '---\ntitle: [oops\n---\n');
    const r = await bulkUpdateItems(
      [
        { id: 'p/bad', file: bad },
        { id: 'p/gone', file: path.join(tmp, 'gone', 'item.md') },
      ],
      () => ({ labels: [] }),
      deps(),
    );
    expect(r.unchanged).toEqual(['p/gone']);
    expect(r.failed.map((f) => f.id)).toEqual(['p/bad']);
    expect(await fs.readFile(bad, 'utf8')).toBe('---\ntitle: [oops\n---\n');
  });
});
