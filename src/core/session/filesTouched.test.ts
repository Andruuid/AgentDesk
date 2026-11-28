import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { NEW_FILE, sessionDirName, type SnapshotFs, SnapshotStore } from './snapshotStore';
import { resolveStoredPath, storedPath, TouchedFiles } from './filesTouched';

const cwd = path.resolve('/work/repo');
const inRepo = (...p: string[]): string => path.join(cwd, ...p);
const outside = path.resolve('/elsewhere/notes.txt');

describe('files touched paths', () => {
  it('stores files under cwd relative with "/" and others absolute', () => {
    expect(storedPath(inRepo('src', 'a.ts'), cwd)).toBe('src/a.ts');
    expect(storedPath(outside, cwd)).toBe(outside);
    expect(storedPath(inRepo('a.ts'), undefined)).toBe(inRepo('a.ts'));
    expect(resolveStoredPath('src/a.ts', cwd)).toBe(inRepo('src', 'a.ts'));
    expect(resolveStoredPath(outside, undefined)).toBe(outside);
    expect(resolveStoredPath('src/a.ts', undefined)).toBeUndefined();
  });

  it('lists a file once, in first-touched order, and keeps the front-matter form', () => {
    const t = new TouchedFiles(['src/a.ts', 42, ''], cwd);
    expect(t.add(inRepo('src', 'a.ts'))).toBe(false);
    expect(t.add(outside)).toBe(true);
    expect(t.add(inRepo('b.ts'))).toBe(true);
    expect(t.add(inRepo('b.ts'))).toBe(false);
    expect(t.stored()).toEqual(['src/a.ts', outside, 'b.ts']);
    expect(t.list()[0]!.path).toBe(inRepo('src', 'a.ts'));
    expect(t.has(inRepo('b.ts'))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('dedupes case- and separator-insensitively on Windows', () => {
    const t = new TouchedFiles([], 'C:\\Repo');
    expect(t.add('C:\\Repo\\Src\\A.ts')).toBe(true);
    expect(t.add('c:/repo/src/a.ts')).toBe(false);
    expect(t.stored()).toEqual(['Src/A.ts']);
    expect(t.list()[0]!.label).toBe('Src\\A.ts');
  });
});

function memoryFs(): SnapshotFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    readText: async (f) => files.get(f),
    writeText: async (f, d) => void files.set(f, d),
    exists: async (f) => files.has(f),
  };
}

describe('snapshot store', () => {
  const root = path.resolve('/gs/snapshots');

  it('keeps the first baseline per file; a new file has an empty baseline', async () => {
    const fs = memoryFs();
    const store = new SnapshotStore(root, { fs, now: () => new Date('2026-11-28T10:00:00Z') });
    const a = inRepo('a.ts');
    expect(await store.recordBaseline('s1', a, { text: 'v1\n' })).toBe(true);
    expect(await store.recordBaseline('s1', a, { text: 'v2\n' })).toBe(false);
    expect(await store.baseline('s1', a)).toEqual({ kind: 'text', text: 'v1\n', source: 'edit' });
    expect(await store.recordBaseline('s1', inRepo('new.ts'), NEW_FILE)).toBe(true);
    expect(await store.baseline('s1', inRepo('new.ts'))).toEqual({ kind: 'new', source: 'edit' });
    expect(await store.baseline('s1', inRepo('other.ts'))).toBeUndefined();
    expect(await store.baseline('s2', a)).toBeUndefined();
    const index = JSON.parse(fs.files.get(path.join(root, 's1', 'index.json'))!);
    expect(index.version).toBe(1);
    expect(index.files.map((e: { path: string; source: string }) => [e.path, e.source])).toEqual([
      [a, 'edit'],
      [inRepo('new.ts'), 'edit'],
    ]);
  });

  it('serializes concurrent records and reads an existing index from disk', async () => {
    const fs = memoryFs();
    const store = new SnapshotStore(root, { fs });
    await Promise.all([
      store.recordBaseline('s1', inRepo('a.ts'), { text: 'first' }),
      store.recordBaseline('s1', inRepo('a.ts'), { text: 'second' }),
      store.recordBaseline('s1', inRepo('b.ts'), { text: 'first' }),
    ]);
    const fresh = new SnapshotStore(root, { fs });
    expect((await fresh.list('s1')).map((e) => e.path)).toEqual([inRepo('a.ts'), inRepo('b.ts')]);
    expect(await fresh.baseline('s1', inRepo('a.ts'))).toEqual({ kind: 'text', text: 'first', source: 'edit' });
    // Content-addressed: equal baselines share one blob.
    expect([...fs.files.keys()].filter((k) => k.includes('blobs'))).toHaveLength(1);
  });

  it('ignores an unreadable index with a warning and uses safe folder names', async () => {
    const fs = memoryFs();
    const warnings: string[] = [];
    fs.files.set(path.join(root, 's1', 'index.json'), '{not json');
    const store = new SnapshotStore(root, { fs, warn: (m) => warnings.push(m) });
    expect(await store.list('s1')).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(sessionDirName('7f0c-abc')).toBe('7f0c-abc');
    expect(sessionDirName('C:\\vault\\x.md')).toMatch(/^id-[0-9a-f]{32}$/);
    expect(sessionDirName('..')).toMatch(/^id-/);
  });
});
