import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { newSessionMeta, type SessionDocument } from '../../core/session/sessionFile';
import { type SnapshotFs, SnapshotStore } from '../../core/session/snapshotStore';
import type { HostToWebview } from '../../shared/protocol/chat';
import { FilesTouchedModule } from './filesTouched';

const cwd = path.resolve('/work/repo');

function setup(stored: string[] = [], files = new Map<string, string>()) {
  const fs: SnapshotFs = {
    readText: async (f) => files.get(f),
    writeText: async (f, d) => void files.set(f, d),
    exists: async (f) => files.has(f),
  };
  const store = new SnapshotStore(path.resolve('/gs/snapshots'), { fs });
  const doc: SessionDocument = {
    meta: { ...newSessionMeta({ id: 's1', provider: 'copilot' }), filesTouched: stored },
    turns: [],
  };
  const posts: HostToWebview[] = [];
  const opened: string[] = [];
  // Resolves on the first diff opened, so tests wait for it instead of a fixed delay.
  let openedOnce!: () => void;
  const firstOpen = new Promise<void>((r) => (openedOnce = r));
  const m = new FilesTouchedModule({
    doc,
    store,
    cwd,
    view: { post: (msg) => posts.push(msg) },
    open: async (file) => {
      opened.push(file);
      openedOnce();
    },
    log: { error: () => undefined },
  });
  const lastFiles = () => {
    const last = posts.filter((p) => p.type === 'filesTouched').at(-1);
    return last?.type === 'filesTouched' ? last.files : undefined;
  };
  return { m, doc, store, posts, opened, firstOpen, lastFiles, files };
}

const edit = (file: string, before: string | undefined, after: string) =>
  ({
    type: 'fileEdit',
    path: file,
    op: before === undefined ? 'create' : 'edit',
    phase: 'applied',
    ...(before !== undefined ? { before } : {}),
    after,
  }) as const;

describe('files touched chat module', () => {
  it('records each applied edit once, with the first snapshot as baseline, and posts chips', async () => {
    const { m, doc, store, lastFiles, opened, firstOpen } = setup();
    await m.ready();
    const a = path.join(cwd, 'src', 'a.ts');
    const n = path.join(cwd, 'new.ts');
    m.onEvent(edit(a, 'v1\n', 'v2\n'));
    m.onEvent(edit(a, 'v2\n', 'v3\n'));
    m.onEvent(edit(n, undefined, 'x'));
    m.onEvent({ type: 'fileEdit', path: path.join(cwd, 'p.ts'), op: 'edit', phase: 'proposed' });
    expect(doc.meta.filesTouched).toEqual(['src/a.ts', 'new.ts']);
    expect(lastFiles()).toEqual([
      { id: 'src/a.ts', label: path.join('src', 'a.ts') },
      { id: 'new.ts', label: 'new.ts', created: true },
    ]);
    m.onWebviewMessage({ type: 'openFileTouched', file: 'src/a.ts' });
    m.onWebviewMessage({ type: 'openFileTouched', file: 'unknown.ts' }); // ignored synchronously
    await firstOpen;
    expect(opened).toEqual([a]);
    expect(await store.baseline('s1', a)).toEqual({ kind: 'text', text: 'v1\n' });
    expect(await store.baseline('s1', n)).toEqual({ kind: 'new' });
  });

  it('a reopened session lists its front-matter plus the snapshot index', async () => {
    const first = setup(['src/a.ts']);
    await first.store.recordBaseline('s1', path.join(cwd, 'b.ts'), 'new');
    const { m, lastFiles } = setup(['src/a.ts'], first.files);
    await m.ready();
    m.onReady();
    expect(lastFiles()).toEqual([
      { id: 'src/a.ts', label: path.join('src', 'a.ts') },
      { id: 'b.ts', label: 'b.ts', created: true },
    ]);
  });
});
