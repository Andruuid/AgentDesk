import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ATTACHMENT_MAX_BYTES } from '../../core/context/attachments';
import type { HostToWebview } from '../../shared/protocol/chat';
import { clearFileListCache, MentionsModule, NO_WORK_ITEM, type MentionsDeps } from './mentions';

let root: string;
let repo: string;
let item: string;
let outside: string;

beforeEach(async () => {
  clearFileListCache();
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-mentions-'));
  repo = path.join(root, 'repo');
  item = path.join(root, 'vault', 'SHOP-482');
  outside = path.join(root, 'secret.txt');
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.mkdir(path.join(item, 'context', 'notes'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'checkout.ts'), 'export const total = 1;\n');
  await fs.writeFile(path.join(repo, 'big.txt'), 'y'.repeat(ATTACHMENT_MAX_BYTES + 5000));
  await fs.writeFile(path.join(item, 'context', 'ticket.md'), '# SHOP-482\nFix the discount.\n');
  await fs.writeFile(path.join(item, 'context', 'spec.pdf'), '%PDF-1.7');
  await fs.writeFile(path.join(item, 'context', 'notes', 'call.md'), 'notes');
  await fs.writeFile(outside, 'top secret');
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function setup(over: Partial<MentionsDeps> = {}) {
  const posts: HostToWebview[] = [];
  const notices: { level: string; text: string }[] = [];
  let listed = 0;
  // Resolves on the first post, so tests wait for it instead of a fixed delay.
  let posted!: () => void;
  const firstPost = new Promise<void>((r) => (posted = r));
  const m = new MentionsModule({
    cwd: repo,
    itemDir: () => item,
    listFiles: async () => {
      listed++;
      return ['README.md', 'src/checkout.ts', 'src/cart.ts', 'docs/checkout.md', 'assets/logo.png'];
    },
    view: {
      post: (msg) => {
        posts.push(msg);
        posted();
      },
      notice: (level, text) => notices.push({ level, text }),
    },
    log: { warn: () => undefined },
    debounceMs: 5,
    ...over,
  });
  return { m, posts, notices, firstPost, listed: () => listed };
}

describe('MentionsModule suggestions', () => {
  it('suggests src/checkout.ts for @chec and reuses the cwd file list', async () => {
    const { m, listed } = setup();
    const r = await m.answer({ kind: 'file', text: 'chec', requestId: 1 });
    expect(r).toMatchObject({ type: 'mentionResults', requestId: 1, kind: 'file' });
    const items = (r as Extract<HostToWebview, { type: 'mentionResults' }>).items;
    expect(items[0]).toEqual({ path: 'src/checkout.ts', label: 'checkout.ts', detail: 'src' });
    await m.answer({ kind: 'file', text: 'logo', requestId: 2 }).then((x) => {
      expect((x as Extract<HostToWebview, { type: 'mentionResults' }>).items[0]?.disabledReason).toMatch(
        /not attachable yet/,
      );
    });
    expect(listed()).toBe(1);
  });

  it('suggests ticket.md for #tic, marks PDFs not attachable, and says "No work item" in the Inbox', async () => {
    const { m } = setup();
    const r = (await m.answer({ kind: 'context', text: 'tic', requestId: 1 })) as Extract<
      HostToWebview,
      { type: 'mentionResults' }
    >;
    expect(r.items.map((i) => i.path)).toEqual(['ticket.md']);
    const all = (await m.answer({ kind: 'context', text: '', requestId: 2 })) as typeof r;
    expect(all.items.map((i) => i.path).sort()).toEqual(['notes/call.md', 'spec.pdf', 'ticket.md']);
    expect(all.items.find((i) => i.path === 'spec.pdf')?.disabledReason).toBe('PDF: not attachable yet');
    const inbox = setup({ itemDir: () => undefined }).m;
    expect(await inbox.answer({ kind: 'context', text: '', requestId: 3 })).toMatchObject({
      items: [],
      empty: NO_WORK_ITEM,
    });
  });

  it('debounces: only the newest query is answered', async () => {
    const { m, posts, firstPost } = setup();
    // Sent synchronously: each one cancels the timer of the one before, so only #3 can ever answer.
    m.onWebviewMessage({ type: 'mentionQuery', kind: 'file', text: 'c', requestId: 1 });
    m.onWebviewMessage({ type: 'mentionQuery', kind: 'file', text: 'ch', requestId: 2 });
    m.onWebviewMessage({ type: 'mentionQuery', kind: 'file', text: 'chec', requestId: 3 });
    await firstPost;
    expect(posts.map((p) => (p as { requestId: number }).requestId)).toEqual([3]);
    m.dispose();
  });
});

describe('MentionsModule attachments', () => {
  it('reads @ and # files into attachment blocks', async () => {
    const { m, notices } = setup();
    const a = await m.attachments([
      { kind: 'file', path: 'src/checkout.ts' },
      { kind: 'context', path: 'ticket.md' },
      { kind: 'file', path: 'src/checkout.ts' },
    ]);
    expect(a.map((x) => x.name)).toEqual(['@src/checkout.ts', '#ticket.md']);
    expect(a[0]!.text).toBe('Attached file: src/checkout.ts\n```ts\nexport const total = 1;\n```');
    expect(a[1]!.text).toContain('Fix the discount.');
    expect(notices).toEqual([]);
  });

  it('cuts a file over 100 KB with a notice', async () => {
    const { m, notices } = setup();
    const [a] = await m.attachments([{ kind: 'file', path: 'big.txt' }]);
    expect(a!.text).toMatch(/\(Truncated: only the first 100 KB of 105 KB are included\.\)$/);
    expect(notices).toEqual([{ level: 'info', text: '@big.txt is 105 KB: only the first 100 KB were attached.' }]);
  });

  it('never reads outside the allowed roots, and leaves PDFs out', async () => {
    const { m, notices } = setup();
    const a = await m.attachments([
      { kind: 'file', path: '../secret.txt' },
      { kind: 'file', path: outside },
      { kind: 'context', path: '../../secret.txt' },
      { kind: 'context', path: 'spec.pdf' },
    ]);
    expect(a).toEqual([]);
    expect(notices.map((n) => n.text)).toEqual([
      expect.stringMatching(/^@\.\.\/secret\.txt was not attached: denied/),
      expect.stringMatching(/was not attached: denied: .* is outside/),
      expect.stringMatching(/^#\.\.\/\.\.\/secret\.txt was not attached: denied/),
      '#spec.pdf was not attached: PDF: not attachable yet.',
    ]);
  });
});
