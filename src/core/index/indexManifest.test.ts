import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { pathKey } from '../vault/sessionRepo';
import { IndexManifest, planScan, type ManifestEntry, type ScannedFile } from './indexManifest';

const live = (n: string) => path.join('C:\v', 'projects', 'p', n);
const arch = (n: string) => path.join('C:\v', 'archive', 'projects', 'p', n);
const counterpart = (f: string) => (f.includes('archive') ? f.replace(`archive${path.sep}`, '') : undefined);

function entry(file: string, mtime = 1, size = 10): ManifestEntry {
  return { key: pathKey(file), file, kind: 'session', archived: file.includes('archive'), mtime, size };
}
function scanned(file: string, mtime = 1, size = 10): ScannedFile {
  return { file, kind: 'session', archived: file.includes('archive'), stamp: { mtime, size } };
}

describe('planScan', () => {
  it('skips unchanged files, reads new and changed ones, drops vanished ones (full)', () => {
    const m = new IndexManifest([entry(live('a.md')), entry(live('b.md')), entry(live('gone.md'))]);
    const plan = planScan(m, [scanned(live('a.md')), scanned(live('b.md'), 2), scanned(live('new.md'))], {
      full: true,
      counterpart,
    });
    expect(plan.unchanged).toBe(1);
    expect(plan.read.map((f) => path.basename(f.file))).toEqual(['b.md', 'new.md']);
    expect(plan.removed.map((e) => path.basename(e.file))).toEqual(['gone.md']);
    expect(plan.moves).toEqual([]);
  });

  it('turns vanished + same stamp at the archive counterpart into a move; a changed stamp is a read', () => {
    const m = new IndexManifest([entry(live('a.md')), entry(live('b.md'))]);
    const plan = planScan(m, [scanned(arch('a.md')), scanned(arch('b.md'), 5)], { full: true, counterpart });
    expect(plan.moves.map((x) => [x.from.file, x.to.file])).toEqual([[live('a.md'), arch('a.md')]]);
    expect(plan.read.map((f) => f.file)).toEqual([arch('b.md')]);
    expect(plan.removed.map((e) => e.file)).toEqual([live('b.md')]);
  });

  it('incremental: only the given vanished entries count', () => {
    const m = new IndexManifest([entry(live('a.md')), entry(live('b.md'))]);
    const plan = planScan(m, [], { full: false, vanished: [entry(live('a.md'))], counterpart });
    expect(plan.removed.map((e) => e.file)).toEqual([live('a.md')]);
  });

  it('finds entries under a folder, case-insensitively on Windows', () => {
    const m = new IndexManifest([entry(live('a.md')), entry(arch('a.md'))]);
    expect(m.under(path.join('C:\v', 'projects')).map((e) => e.file)).toEqual([live('a.md')]);
    if (process.platform === 'win32') expect(m.get(live('A.MD'))?.file).toBe(live('a.md'));
  });
});
